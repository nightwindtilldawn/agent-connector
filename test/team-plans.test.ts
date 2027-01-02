// Team, milestone 4 (docs/adr/0007-team-coordination-loop.md, "Plans"; docs/team.md): plans a run's leader proposes
// and the owner approves. These tests hold that a proposal creates nothing and is answered only as received, that
// every session that may not propose gets one identical refusal, that approval creates exactly what the owner was
// shown in one transaction or nothing, that a second approval, an earlier revision and a stale plan change nothing,
// and that nothing an agent can read shows a workstream the owner hid, a name conflict or another project.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PLAN_SCHEMA, type PlanProposal, type PlanTask, TEAM_LIMITS, WORKSTREAM_NAME_LIMIT } from "../src/api-types.ts";
import { type Db, openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { handleAgentApi, listedTools, offeredTool } from "../src/messaging/agent-api.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { type AgentIntegration, Integrations } from "../src/messaging/integration.ts";
import { GROK_TEAM_TOOLS } from "../src/messaging/integrations/grok-acp-relay.ts";
import { peerTools } from "../src/messaging/integrations/grok-peer-frames.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Projects, type Whereabouts } from "../src/messaging/projects.ts";
import { migrate, MIGRATIONS } from "../src/migrations.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { NO_PLAN_REQUEST, needsPlan, PLAN_KEY_LIMIT, PLAN_RECEIVED, type PlanCard, planProposal, planTaskId, TeamPlans } from "../src/team-plans.ts";
import { approvedRunTaskOf, TeamRuns, leadingRefusal } from "../src/team-runs.ts";
import { type SessionNow, WorkClaims } from "../src/working-claims.ts";
import { WORKING_STATE_TOOLS, workingStateTools } from "../src/working-claims-tools.ts";
import { ClaimError } from "../src/working-errors.ts";
import { roleTemplate, roleTemplates } from "../src/working-roles.ts";
import { TASK_LIMITS, WorkingState } from "../src/working-state.ts";
import { WORKSTREAM_LIMITS, Workstreams } from "../src/workstreams.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-plans-"));
after(() => rmSync(root, { recursive: true, force: true }));
const folder = (name: string) => {
  const p = join(root, name);
  mkdirSync(p, { recursive: true });
  return p;
};
const P1 = folder("project-one");
const P2 = folder("project-two");
/** A folder of project one that strict placement may still refuse, as it does one it can't verify. */
const P1_SUB = folder(join("project-one", "sub"));
const PLANS = MIGRATIONS.find((m) => m.description.startsWith("Team: a run's plans"))!;
/** The role a team run's leader is appointed with, and the one from before Team: both are the registry's. */
const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
const OLD_LEADER = roleTemplates().find((r) => r.actions.includes("offer") && !r.actions.includes("propose"))!.id;
const REVIEWER = roleTemplates().find((r) => r.actions.includes("review"))!.id;
// The roles later revisions add to the catalogue (docs/team-coordinator.md; ADR 0012's coordinator with authority;
// the arbiter of docs/team-review-rounds.md). A ledger from before them records them at its first start here, beside
// the roles it recorded, which stay as written.
const ADDED_ROLES = roleTemplates()
  .filter((r) => r.actions.includes("coordinate") || r.actions.includes("arbitrate"))
  .map((r) => r.id);
/** The roles a ledger recorded before this revision, as text: every recorded role but the ones added since. */
const recordedRoles = (db: Db): string => {
  const rows = db.prepare("SELECT * FROM work_roles ORDER BY id").all() as Array<{ id: string }>;
  for (const added of ADDED_ROLES) assert.equal(rows.filter((r) => r.id === added).length, 1, "an added role is recorded once");
  return JSON.stringify(rows.filter((r) => !ADDED_ROLES.includes(r.id)));
};
const REFUSED = { ok: false, code: "no-plan-request", refused: NO_PLAN_REQUEST };
/**
 * The role catalogue (work_roles) as the revision below this one records it, written out row by row. A ledger that
 * revision started on holds exactly these rows, and a recorded role never changes: this version must start on them
 * as they are. Never read from this version's registry: that would seed an old ledger with whatever this version
 * says a role is, and hide a role it changed.
 */
const BASE_ROLES = [
  { id: "leader", schema: "role/1", label: "Leader", actions: '["offer"]', exclusive: 1 },
  { id: "leader-2", schema: "role/1", label: "Team leader", actions: '["offer","oversee","propose"]', exclusive: 1 },
  { id: "reviewer", schema: "role/1", label: "Reviewer", actions: '["review"]', exclusive: 0 },
];
/** The catalogue as a ledger from before Team records it: the two roles of 12 December. */
const EARLIER_ROLES = BASE_ROLES.filter((r) => r.id !== "leader-2");
const recordRoles = (db: Db, roles: typeof BASE_ROLES) => {
  for (const r of roles)
    db.prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES (?, ?, ?, ?, ?)").run(r.id, r.schema, r.label, r.actions, r.exclusive);
};
const IDENTITY = "root-identity";

const who = (agent: string, sessionId: string, workspace: string, trust: TrustLevel = "corroborated"): AgentSessionPrincipal => ({
  kind: "agent-session",
  agent,
  sessionId,
  workspace,
  evidence: [{ kind: "runtime-corroborated", source: "test" }],
  trust,
});
const A1 = who("alpha", "a1", P1);
const A2 = who("alpha", "a2", P1);
const A3 = who("alpha", "a3", P2);
const A4 = who("alpha", "a4", P1);
const B2 = who("beta", "b2", P1);
const G1 = who("gamma", "g1", P1);

const task = (key: string, more: Partial<PlanTask> = {}): PlanTask => ({
  key,
  title: `Task ${key}`,
  objective: `Do ${key}.`,
  acceptance: [`${key} works`],
  dependencies: [],
  agent: null,
  reviewer: null,
  ...more,
});
/** Three dependent tasks in a new workstream. */
const plan = (more: Partial<PlanProposal> = {}): PlanProposal => ({
  schema: PLAN_SCHEMA,
  workstream: { create: { name: "Importer", purpose: "Bring the old records in." } },
  tasks: [task("parse"), task("store", { dependencies: ["parse"] }), task("report", { dependencies: ["store"], ownerOnly: true })],
  ...more,
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ClaimError) return error.code;
    throw error;
  }
  return null;
};

let setups = 0;

/**
 * Two projects. alpha a1 and a2 and beta b2 work in project one, alpha a3 in project two. Agents may claim and Team
 * is on in project one. `listing` says what a session's agent reports now; a session missing there is listed in its
 * own folder. With `offers` the engine offers an approved plan's tasks by itself, as it does once it is wired for that.
 */
function setup(
  opts: {
    db?: Db;
    team?: boolean;
    offers?: boolean;
    receipts?: boolean;
    related?: (a: string, b: string) => "none" | "related" | "unknown";
    behind?: number;
  } = {},
) {
  const db = opts.db ?? openDb(":memory:");
  const projects = new Projects(db);
  projects.register(P1);
  projects.register(P2);
  const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
  const ids = { P1: projectOf(P1)!, P2: projectOf(P2)! };
  assert.ok(ids.P1 && ids.P2 && ids.P1 !== ids.P2);
  const access = new AgentAccess(db);
  const folders: Record<string, string> = {
    "alpha:a1": P1,
    "alpha:a2": P1,
    "alpha:a3": P2,
    "alpha:a4": P1,
    "alpha:a5": P1,
    "beta:b2": P1,
    "gamma:g1": P1,
    "grok-acp:session": P1,
  };
  const listing = new Map<string, SessionNow>();
  const sessionNow = async (p: AgentSessionPrincipal): Promise<SessionNow> => {
    const key = `${p.agent}:${p.sessionId}`;
    await world.asked?.(key);
    if (listing.has(key)) return listing.get(key) as SessionNow;
    return key in folders ? { workspace: folders[key] } : null;
  };
  // What a test changes of the world: the project folder's identity, the strict placement a scoped designation needs,
  // and what happens while a session's agent is asked for it.
  const world: {
    identity: string | null;
    strict: (workspace: string | null) => string | null;
    asked?: (session: string) => Promise<void>;
    /** Told of each change a store announces. */
    told?: () => void;
    contact: "allow" | "hold";
  } = {
    identity: IDENTITY,
    strict: projectOf,
    contact: "allow",
  };
  // Each integration with the tools it declares, as the dispatcher reads them. gamma is a managed Grok session that
  // was started to collaborate: its declared tools are that module's own list.
  const integrations = new Integrations();
  const identity = {} as AgentIntegration["identity"];
  for (const id of ["alpha", "beta"]) integrations.register({ id, identity, tools: WORKING_STATE_TOOLS });
  integrations.register({ id: "grok-acp", identity, tools: GROK_TEAM_TOOLS });
  integrations.register({ id: "gamma", identity, tools: peerTools });
  const registry = new AgentTools();
  const ws = new WorkingState(db);
  // The engine's clock: a count of its own, or, with `behind`, the real one running that much late until the test
  // catches it up. The dispatcher and the grants it issues go by the real one.
  let now = opts.behind === undefined ? 1_700_000_000_000 : 0;
  let behind = opts.behind ?? 0;
  const clock = () => {
    now = opts.behind === undefined ? now + 1 : Math.max(now + 1, Date.now() - behind);
    return now;
  };
  const grants = new Grants();
  let announced = 0;
  const runs: TeamRuns = new TeamRuns(db, { settings: (project) => claims.settings(project), clock });
  // As the engine wires them: every store tells the same pages (src/compose.ts).
  const onChange = () => {
    announced++;
    world.told?.();
  };
  const streams = new Workstreams(db, { projects, sessions: () => "top", onChange, clock });
  const plans: TeamPlans = new TeamPlans(db, {
    state: ws,
    runs,
    workstreams: streams,
    settings: (project) => claims.settings(project),
    access: (principal, integration) => access.check(principal, integration).ok,
    sessionNow,
    review: () => claims.planReview(),
    offered: (agent, tool) => offeredTool(registry, integrations.get(agent), integrations.get(agent), tool),
    delegate: (id, scope, folder, at) => claims.delegateWithin(id, scope, folder, at),
    ...(opts.offers && { decided: (decision: { run: string; plan: string; at: number }) => claims.planDecided(decision) }),
    onChange,
    clock,
  });
  const claims: WorkClaims = new WorkClaims(db, ws, {
    access,
    projectOf,
    projectNow: (workspace) => projects.onlyProject(workspace),
    sessionNow,
    scopeIdentity: () => world.identity,
    scopeProject: (workspace) => world.strict(workspace),
    contact: { check: () => world.contact, hierarchy: () => "ok" },
    // The session hierarchy a review reads: nobody owns anybody, unless a test says otherwise.
    related: opts.related ?? (() => "none"),
    // The connections a session holds now, as the engine reads them from its live grants.
    connections: (session) => grants.held(session, opts.behind === undefined ? now : Date.now()),
    // `team: false` builds the claims as they were before Team: with no run and no plan to tell.
    ...(opts.team === false ? {} : { team: runs, plans }),
    ...(opts.offers && { teamWork: {} }),
    ...(opts.receipts && { teamWork: { reply: () => "started" } }),
    clock,
  });
  const tools = new Map(workingStateTools(claims).map((t) => [t.name, t]));
  for (const tool of tools.values()) registry.register(tool);
  let n = 0;
  const keys = `s${++setups}-`;
  /** One call through a tool's own handler, as the relay's dispatcher makes it. */
  const call = (principal: AgentSessionPrincipal, name: string, args: Record<string, unknown> = {}, idempotencyKey = `${keys}k${++n}`) => {
    const tool = tools.get(name)!;
    return tool.run({ principal, integration: principal.agent, args, idempotencyKey, meta: undefined, grantExpiresAt: 0 } as Parameters<
      typeof tool.run
    >[0]) as Promise<Record<string, unknown>>;
  };
  /**
   * The plan request a caller would name: its own project's open run and the designation that leads it, the two ids
   * the leader's list_tasks shows. Every caller names them here, the leader or not, so a refusal is never for a
   * missing id.
   */
  const request = (principal: AgentSessionPrincipal) => {
    const open = runs.openRun(projectOf(principal.workspace) ?? "");
    return { run: open?.id, designation: open?.leader ?? undefined };
  };
  const propose = (principal: AgentSessionPrincipal, proposal: unknown = plan(), named: Record<string, unknown> = request(principal)) =>
    call(principal, "propose_plan", { ...named, plan: proposal });
  /** Team on in project one, a1 its leader under the team leader role, and a run. */
  const started = async () => {
    claims.setSettings(ids.P1, { mode: "ask", team: "ask" });
    const leader = (await claims.designate(ids.P1, "alpha:a1", TEAM_LEADER)).designation;
    return { leader, run: runs.start(ids.P1, { goal: "Ship the importer.", leader }) };
  };
  const count = (sql: string, ...params: Array<string | number>) => Number((db.prepare(sql).get(...params) as { n: number }).n);
  /** The owner creates a workstream in a project, by the owner's own action. */
  const stream = (project: string, name: string) =>
    streams.apply({ action: "create", expectedRevision: streams.snapshot().revision, project, name }).workstream as string;
  /** Everything a plan's approval may write, as rows: tasks, the organization, the run's tasks, events and the audit log. */
  const written = () =>
    JSON.stringify(
      [
        "work_tasks",
        "work_task_history",
        "work_task_scopes",
        "work_delegations",
        "workstreams",
        "workstream_revision",
        "workstream_task_placements",
        "team_workstream_notes",
        "team_run_tasks",
        "team_run_events",
        "team_plans",
        "audit_log",
        "work_designations",
        "work_offers",
        "work_claims",
      ].map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()]),
    );
  const waiting = (run: string) => plans.waitingFor(run)!;
  /** What a call of claim_task for a task names once the engine did what it does next: its offer, where there is one. */
  const offered = async (id: string) => {
    await claims.teamSettled();
    const offer = db.prepare("SELECT id FROM work_offers WHERE task = ? AND state = 'pending'").get(id) as { id: string } | undefined;
    return { task: id, ...(offer && { offer: offer.id }) };
  };
  return {
    offered,
    db,
    ids,
    access,
    listing,
    ws,
    runs,
    streams,
    plans,
    claims,
    clock,
    last: () => now,
    /** Puts another proposal in a stored revision, as one written before a check of this version holds it. */
    stored: (id: string, proposal: PlanProposal) => {
      const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'team_plans_fixed'").get() as { sql: string };
      db.exec("DROP TRIGGER team_plans_fixed");
      db.prepare("UPDATE team_plans SET proposal = ? WHERE id = ?").run(JSON.stringify(proposal), id);
      db.exec(sql);
    },
    tools,
    call,
    propose,
    request,
    started,
    count,
    stream,
    written,
    waiting,
    world,
    projectOf,
    projects,
    grants,
    registry,
    sessionNow,
    tick: (ms: number) => {
      if (opts.behind === undefined) now += ms;
      else behind -= ms;
    },
    announced: () => announced,
  };
}

// ---- the shape of a plan ----

test("a plan is plan/1: one workstream, 1 to 20 tasks with unique keys, 1 to 20 criteria each, and a limit on every text", () => {
  const ok = planProposal(plan());
  assert.deepEqual(ok, plan());
  // Left-out optional fields are filled in, text is trimmed, and ownerOnly is kept only when true.
  const filled = planProposal({
    schema: PLAN_SCHEMA,
    workstream: { create: { name: "  Importer  " } },
    tasks: [{ key: "a", title: " A ", objective: "Line one.\nLine two.", acceptance: [" works "], ownerOnly: false }],
  });
  assert.deepEqual(filled.workstream, { create: { name: "Importer", purpose: "" } });
  assert.deepEqual(filled.tasks, [
    { key: "a", title: "A", objective: "Line one.\nLine two.", acceptance: ["works"], dependencies: [], agent: null, reviewer: null },
  ]);
  const refused = (bad: unknown, why: RegExp) =>
    assert.throws(
      () => planProposal(bad),
      (error) => error instanceof ClaimError && error.code === "invalid" && why.test(error.message),
      String(why),
    );
  refused(null, /must be an object/);
  refused({ ...plan(), schema: "plan/2" }, /schema "plan\/1"/);
  refused({ ...plan(), extra: 1 }, /Unknown field/);
  refused({ ...plan(), workstream: {} }, /one existing workstream by id, or one to create/);
  refused({ ...plan(), workstream: { existing: "w", create: { name: "n" } } }, /not both/);
  refused({ ...plan(), workstream: { existing: "" } }, /workstream's id/);
  refused({ ...plan(), workstream: { create: { name: "" } } }, /name is required/);
  refused({ ...plan(), workstream: { create: { name: "x".repeat(WORKSTREAM_NAME_LIMIT + 1) } } }, /longer than 80/);
  refused({ ...plan(), workstream: { create: { name: "n", purpose: "x".repeat(TEAM_LIMITS.workstreamPurposeChars + 1) } } }, /longer than 200/);
  refused({ ...plan(), workstream: { create: { name: "n", purpose: "two\nlines" } } }, /one line/);
  refused({ ...plan(), tasks: [] }, /1 to 20 tasks/);
  refused({ ...plan(), tasks: Array.from({ length: TEAM_LIMITS.planTasks + 1 }, (_, i) => task(`t${i}`)) }, /1 to 20 tasks/);
  assert.equal(planProposal({ ...plan(), tasks: Array.from({ length: TEAM_LIMITS.planTasks }, (_, i) => task(`t${i}`)) }).tasks.length, 20);
  refused({ ...plan(), tasks: [task("a", { acceptance: [] })] }, /1 to 20 criteria/);
  refused({ ...plan(), tasks: [task("a", { acceptance: Array.from({ length: TEAM_LIMITS.taskCriteria + 1 }, () => "c") })] }, /1 to 20 criteria/);
  refused({ ...plan(), tasks: [task("a", { acceptance: ["x".repeat(TASK_LIMITS.criterion + 1)] })] }, /longer than 300/);
  refused({ ...plan(), tasks: [task("a", { title: "x".repeat(TASK_LIMITS.title + 1) })] }, /longer than 120/);
  refused({ ...plan(), tasks: [task("a", { title: "two\nlines" })] }, /one line/);
  refused({ ...plan(), tasks: [task("a", { objective: "x".repeat(TASK_LIMITS.objective + 1) })] }, /longer than 2000/);
  refused({ ...plan(), tasks: [task("a", { objective: "" })] }, /objective is required/);
  refused({ ...plan(), tasks: [task("A")] }, /key uses lower-case/);
  refused({ ...plan(), tasks: [task("x".repeat(PLAN_KEY_LIMIT + 1))] }, /at most 40 characters/);
  refused({ ...plan(), tasks: [task("a"), task("a")] }, /^Task 2: key is the same as task 1's/);
  refused({ ...plan(), tasks: [{ ...task("a"), status: "done" }] }, /Unknown field/);
  refused({ ...plan(), tasks: [task("a", { agent: "not a session" })] }, /names a session/);
  refused({ ...plan(), tasks: [task("a", { reviewer: "alpha" })] }, /names a session/);
  refused({ ...plan(), tasks: [{ ...task("a"), ownerOnly: "yes" }] }, /ownerOnly is true/);
  // Half of a surrogate pair is no character: storage would keep another text than the owner was shown.
  const broken = "a\ud800b";
  refused({ ...plan(), workstream: { existing: broken } }, /workstream's id/);
  refused({ ...plan(), workstream: { create: { name: broken } } }, /name must be one line of plain text/);
  refused({ ...plan(), workstream: { create: { name: "n", purpose: broken } } }, /purpose must be one line of plain text/);
  refused({ ...plan(), tasks: [task("a", { title: broken })] }, /title must be one line of plain text/);
  refused({ ...plan(), tasks: [task("a", { objective: `Line one.\n${broken}` })] }, /objective must be plain text/);
  refused({ ...plan(), tasks: [task("a", { acceptance: ["works", broken] })] }, /^Task 1: acceptance criterion 2 must be one line of plain text/);
  assert.equal(planProposal(plan({ tasks: [task("a", { title: "Ship \u{1f680}" })] })).tasks[0].title, "Ship \u{1f680}");
  // Twenty tasks at their own limits are more than a plan may hold.
  const big = Array.from({ length: 20 }, (_, i) =>
    task(`t${i}`, { objective: "x".repeat(2000), acceptance: Array.from({ length: 20 }, () => "y".repeat(300)) }),
  );
  refused({ ...plan(), tasks: big }, /at most 64 KB/);
});

test("a plan's dependencies name tasks of the same plan and form no loop", () => {
  const refused = (tasks: PlanTask[], why: RegExp) =>
    assert.throws(
      () => planProposal(plan({ tasks })),
      (error) => error instanceof ClaimError && error.code === "invalid" && why.test(error.message),
      String(why),
    );
  refused([task("a", { dependencies: ["a"] })], /^Task 1: dependency 1 is the task itself/);
  refused([task("a", { dependencies: ["b"] }), task("b", { dependencies: ["a"] })], /form a loop: task 1 → task 2 → task 1\./);
  refused(
    [task("a", { dependencies: ["c"] }), task("b", { dependencies: ["a"] }), task("c", { dependencies: ["b"] }), task("d")],
    /form a loop: task 1 → task 3 → task 2 → task 1\./,
  );
  refused([task("a", { dependencies: ["elsewhere"] })], /^Task 1: dependency 1 isn't the key of a task of this plan/);
  refused([task("a"), task("b", { dependencies: ["a", "a"] })], /^Task 2: dependency 2 is the same as dependency 1/);
  // A diamond is no loop.
  const diamond = [task("a"), task("b", { dependencies: ["a"] }), task("c", { dependencies: ["a"] }), task("d", { dependencies: ["b", "c"] })];
  assert.equal(planProposal(plan({ tasks: diamond })).tasks.length, 4);
});

// ---- what agents are told the tools are ----

test("propose_plan is offered only while some project has Team on: with Team off everywhere, discovery answers byte for byte as without it", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask" });
  const NAMES = ["list_tasks", "claim_task", "report_progress", "release_task", "assign_task", "review_task"];
  /** A relay's integration and the registry it is served from: as built now, or as before propose_plan existed. */
  const engine = (withPlans: boolean) => {
    const tools = new AgentTools();
    for (const tool of workingStateTools(s.claims)) if (withPlans || tool.name !== "propose_plan") tools.register(tool);
    const integrations = new Integrations().register({
      id: "alpha",
      tools: withPlans ? [...NAMES, "propose_plan"] : NAMES,
      identity: { resolve: () => ({ ok: false, reason: "unused" }), stillMatches: () => true, grantContextKey: () => "ctx" },
      sessions: { list: () => [], eligibility: (sessionId: string) => ({ ok: true, session: { id: sessionId } }) },
    } as never);
    const ask = async (path: string, method: string, headers: Record<string, string>) => {
      let answer: { status: number; body: Record<string, unknown> } | undefined;
      const handled = await handleAgentApi({ headers: { "x-agent-key": "k", ...headers }, socket: {} } as never, {} as never, path, method, {
        integrations,
        grants: new Grants({ idleMs: 60_000, lifetimeMs: 600_000 }),
        access: s.access,
        tools,
        agentKey: () => "k",
        readBody: async () => ({ integration: "alpha", relayId: "relay-1", idempotencyKey: "k1", arguments: { plan: plan() } }),
        json: (_res: unknown, status: number, body: unknown) => {
          answer = { status, body: body as Record<string, unknown> };
        },
      } as never);
      assert.equal(handled, true);
      return answer!;
    };
    return {
      tools,
      integrations,
      discovery: async () => JSON.stringify(await ask("/api/v1/agent/tools", "GET", { "x-agent-integration": "alpha" })),
      call: () => ask("/api/v1/agent/tools/propose_plan", "POST", {}),
    };
  };
  const now = engine(true);
  const before = engine(false);
  // Team off everywhere: the list, its digest and the instructions are what they were, and a call to the tool is
  // answered as a call to a tool that doesn't exist.
  const off = await now.discovery();
  assert.equal(off, await before.discovery());
  assert.ok(off.includes('"list_tasks"') && !off.includes("propose_plan"));
  assert.deepEqual(await now.call(), await before.call());
  assert.deepEqual(await now.call(), { status: 404, body: { error: "No tool propose_plan." } });
  assert.equal(JSON.stringify(listedTools(now.tools, now.integrations, undefined)), JSON.stringify(listedTools(before.tools, before.integrations, undefined)));
  assert.equal(now.tools.instructions([...NAMES, "propose_plan"]), before.tools.instructions(NAMES));
  // Team on in one project: the tool is listed, and the digest a relay compares at its next report has changed, so
  // a relay that reports tells its client the list changed.
  s.claims.setSettings(s.ids.P1, { team: "ask" });
  const on = JSON.parse(await now.discovery()) as { body: { tools: Array<{ name: string }>; catalog: string } };
  assert.deepEqual(
    on.body.tools.map((t) => t.name),
    [...NAMES, "propose_plan"],
  );
  assert.notEqual(on.body.catalog, (JSON.parse(off) as typeof on).body.catalog);
  assert.notEqual((await now.call()).status, 404);
  // Team on with agent claims off can start no run, so nothing is offered; and off again is as it was.
  s.claims.setSettings(s.ids.P1, { mode: "off" });
  assert.equal(await now.discovery(), off);
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "off" });
  assert.equal(await now.discovery(), off);
  assert.equal(await now.discovery(), await before.discovery());
});

// ---- proposing ----

test("a leader at routing trust proposes; the answer says only that the plan was received, and nothing is created", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  assert.equal(s.plans.needsPlan(run.id), true);
  assert.equal(needsPlan(s.db, run.id), true);
  const routing = { ...A1, trust: "routing" as const };
  const before = s.count("SELECT count(*) AS n FROM work_tasks");
  const answer = await s.propose(routing);
  assert.deepEqual(answer, { ...PLAN_RECEIVED });
  assert.deepEqual(answer, { ok: true, state: "received" });
  const stored = s.waiting(run.id);
  assert.deepEqual(
    [stored.revision, stored.state, stored.author, stored.proposal, stored.workstream, stored.tasks],
    [1, "proposed", { session: "alpha:a1", designation: leader }, plan(), null, null],
  );
  assert.equal(s.plans.needsPlan(run.id), false);
  assert.equal(s.count("SELECT count(*) AS n FROM work_tasks"), before);
  assert.equal(s.count("SELECT count(*) AS n FROM workstreams"), 0);
  assert.equal(s.count("SELECT count(*) AS n FROM team_run_tasks"), 0);
  // The same leader at routing trust still can't offer: proposing needs less than offering does.
  assert.equal(((await s.call(routing, "list_tasks")).designations as Array<{ actions: Array<{ action: string; usable: boolean }> }>)[0].actions.length, 3);
  assert.deepEqual(
    ((await s.call(routing, "list_tasks")).designations as Array<{ actions: Array<{ action: string; usable: boolean }> }>)[0].actions.map((a) => [
      a.action,
      a.usable,
    ]),
    [
      ["offer", false],
      ["oversee", false],
      ["propose", true],
    ],
  );
  // A retry with the same request id and the same plan replays the answer and stores nothing more.
  const twice = await s.call(A1, "propose_plan", { ...s.request(A1), plan: plan() }, "same-key");
  assert.deepEqual(twice, { ok: true, state: "received" });
  assert.deepEqual(await s.call(A1, "propose_plan", { ...s.request(A1), plan: plan() }, "same-key"), twice);
  assert.deepEqual(
    s.plans.list(run.id).map((p) => [p.revision, p.state]),
    [
      [2, "proposed"],
      [1, "superseded"],
    ],
  );
  // A plan whose text is wrong is told what is wrong with the text, and replaces nothing.
  const bad = await s.propose(A1, { ...plan(), tasks: [] });
  assert.deepEqual([bad.ok, bad.code], [false, "invalid"]);
  assert.match(String(bad.refused), /1 to 20 tasks/);
  assert.equal(s.waiting(run.id).revision, 2);
});

test("a session that may not propose gets one fixed answer, whatever the reason and whatever it sent", async () => {
  const s = setup();
  // No project set up for Team at all, and no run.
  s.claims.setSettings(s.ids.P1, { mode: "ask" });
  assert.deepEqual(await s.propose(A1), REFUSED);
  const { run } = await s.started();
  // A session that is nobody's leader; one in another project; one that reviews.
  assert.deepEqual(await s.propose(A2), REFUSED);
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  assert.deepEqual(await s.propose(A3), REFUSED);
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  assert.deepEqual(await s.propose(B2), REFUSED);
  // A leader of another part of the project: a2 leads one workstream, and the run is the whole project's.
  const lane = s.stream(s.ids.P1, "Lane");
  await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER, { scope: lane, verify: () => IDENTITY });
  assert.deepEqual(await s.propose(A2), REFUSED);
  assert.deepEqual(await s.propose(A2, plan({ workstream: { existing: lane } })), REFUSED);
  // The answer is the same for a plan that could never be taken: who may propose is decided first.
  assert.deepEqual(await s.propose(A2, { nonsense: true }), REFUSED);
  assert.deepEqual(await s.propose(A3, null), REFUSED);
  // Nothing but the leader's own proposal is stored, and no refused session reads anything of the run.
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
  assert.equal(s.plans.list(run.id).length, 1);
  for (const other of [A2, A3, B2]) assert.equal("run" in (await s.call(other, "list_tasks")), false);
  // A leader whose access is revoked: its designation ends for good, so restoring access doesn't bring the run's
  // leader back, and the plan it proposed no longer stands.
  s.access.revoke({ kind: "session", agent: "alpha", sessionId: "a1" });
  assert.deepEqual(await s.propose(A1), REFUSED);
  s.access.restore({ kind: "session", agent: "alpha", sessionId: "a1" });
  assert.deepEqual(await s.propose(A1), REFUSED);
  assert.deepEqual([s.plans.list(run.id)[0].state, s.plans.list(run.id)[0].reason], ["stale", "leader-changed"]);
});

test("Team off: propose_plan refuses with the fixed answer and list_tasks shows no run, exactly as in a project that never had Team", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask" });
  // A leader appointed as before Team, the only way while it is off.
  await s.claims.designate(s.ids.P1, "alpha:a1", OLD_LEADER);
  const off = await s.propose(A1);
  assert.deepEqual(off, REFUSED);
  const listed = await s.call(A1, "list_tasks");
  assert.equal("run" in listed, false);
  assert.ok(!/"team"/i.test(JSON.stringify(listed)));
  assert.equal(s.count("SELECT count(*) AS n FROM team_plans"), 0);
  // Team turned off ends a run: the leader that proposed a moment ago is refused like everyone else, and nothing
  // of Team's is read or written for the project any more.
  const { run } = await s.started();
  const lane = s.stream(s.ids.P1, "Lane");
  s.plans.describeWorkstream(lane, { purpose: "A lane." });
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
  const waiting = s.waiting(run.id);
  s.claims.setSettings(s.ids.P1, { team: "off" });
  assert.deepEqual(await s.propose(A1), REFUSED);
  assert.equal("run" in (await s.call(A1, "list_tasks")), false);
  assert.ok(!JSON.stringify(await s.call(A1, "list_tasks")).includes("A lane."));
  assert.deepEqual([s.plans.list(run.id)[0].state, s.plans.list(run.id)[0].reason], ["stale", "run-ended"]);
  assert.deepEqual(s.plans.workstreams(s.ids.P1), []);
  const before = s.written();
  for (const [refused, act] of [
    ["team-off", () => s.plans.describeWorkstream(lane, { purpose: "Changed.", hideFromAgents: true })],
    ["plan-stale", () => s.plans.approve(waiting.id, 1)],
    ["plan-stale", () => s.plans.edit(waiting.id, 1, plan())],
    ["plan-stale", () => s.plans.decline(waiting.id, 1)],
  ] as Array<[string, () => unknown]>)
    assert.equal(code(act), refused);
  assert.equal(s.written(), before);
  // Agents off altogether: the same words.
  s.claims.setSettings(s.ids.P1, { mode: "off" });
  assert.deepEqual(await s.propose(A1), REFUSED);
});

test("with Team off, every agent call is answered byte for byte as by an engine with no Team wiring, and no Team table is written", async () => {
  const TEAM_TABLES = ["team_runs", "team_run_tasks", "team_run_events", "team_plans", "team_workstream_notes", "team_plan_calls", "team_sightings"];
  const through = async (wired: boolean) => {
    const s = setup({ team: wired });
    s.claims.setSettings(s.ids.P1, { mode: "ask", offers: "designated" });
    s.claims.setSettings(s.ids.P2, { mode: "allow" });
    s.ws.create([
      { id: "a", title: "A", objective: "Do a.", acceptance: ["a works"], project: s.ids.P1 },
      { id: "b", title: "B", objective: "Do b.", acceptance: ["b works"], dependencies: ["a"], project: s.ids.P1 },
      { id: "c", title: "C", objective: "Do c.", acceptance: ["c works"], project: s.ids.P2 },
    ]);
    s.stream(s.ids.P1, "Lane");
    const lead = (await s.claims.designate(s.ids.P1, "alpha:a1", OLD_LEADER)).designation;
    await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
    let k = 0;
    const answers: unknown[] = [];
    const ask = async (principal: AgentSessionPrincipal, name: string, args: Record<string, unknown> = {}) =>
      answers.push([name, await s.call(principal, name, args, `cmp-${++k}`)]);
    for (const p of [A1, A2, B2, A3, { ...A2, trust: "routing" as const }]) await ask(p, "list_tasks");
    await ask(A1, "propose_plan", { run: "none", designation: lead, plan: plan() });
    await ask(A2, "propose_plan", { plan: { nonsense: true } });
    await ask(A3, "propose_plan", {});
    await ask(A2, "claim_task", { task: "a" });
    await ask(A3, "claim_task", { task: "c" });
    await ask(A1, "assign_task", { designation: lead, task: "a", revision: 1, to: "beta:b2" });
    await ask(B2, "review_task", { designation: "none", proposal: "none" });
    for (const p of [A1, A2, B2, A3]) await ask(p, "list_tasks");
    // What a client is told of each tool is the same list either way.
    const declared = [...s.tools.values()].map((t) => [t.name, t.description, t.guidance ?? null, t.inputSchema, t.requiredTrust]);
    const team = TEAM_TABLES.map((name) => [name, s.count(`SELECT count(*) AS n FROM ${name}`)]);
    const text = JSON.stringify({ answers, declared }).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
    // What an agent can read with Team off: every answer, and every tool but propose_plan, which isn't offered then.
    const readable = JSON.stringify({ answers, declared: declared.filter(([name]) => name !== "propose_plan") });
    return { text, readable, team, proposals: answers.filter(([name]: any) => name === "propose_plan").map(([, answer]: any) => answer) };
  };
  const wired = await through(true);
  const bare = await through(false);
  assert.equal(wired.text, bare.text);
  assert.ok(wired.text.length > 2000 && wired.text.includes('"a works"'), "the answers were compared, not two empty texts");
  assert.deepEqual(wired.proposals, [REFUSED, REFUSED, REFUSED]);
  assert.ok(!/"run"|"team"/i.test(wired.readable));
  // No Team table holds a row for it.
  assert.deepEqual(
    wired.team,
    TEAM_TABLES.map((name) => [name, 0]),
  );
});

test("propose_plan has a budget of its own: refused proposals never use up the writes the other task tools share, and with Team off in the caller's project they leave nothing behind", async () => {
  const s = setup();
  const { leader } = await s.started();
  const one = (id: string, project: string) => ({ id, title: id, objective: `Do ${id}.`, acceptance: ["works"], project });
  s.ws.create([one("a", s.ids.P1), one("b", s.ids.P1), one("c", s.ids.P2), one("d", s.ids.P2)]);
  s.claims.setSettings(s.ids.P2, { mode: "allow", limits: { writesPerMinute: 2 } });
  const records = () =>
    JSON.stringify(
      ["work_agent_writes", "work_agent_requests", "work_events", "work_claims", "audit_log", "team_plan_calls", "team_sightings"].map((name) =>
        s.db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all(),
      ),
    );
  // Team is on in project one, so the tool is offered everywhere. In project two it is off: a3 holds a claim there.
  assert.equal((await s.call(A3, "claim_task", { task: "c" })).state, "active");
  const before = records();
  for (let i = 0; i < 30; i++) assert.deepEqual(await s.propose(A3, plan(), { run: "r", designation: leader }), REFUSED);
  // Not even its claim ends when the refused call came at a lower trust, as an unknown tool's call would end nothing.
  assert.deepEqual(await s.propose({ ...A3, trust: "routing" }), REFUSED);
  // Refused by the dispatcher, before the tool ran: the same.
  for (const why of ["access", "identity"] as const)
    s.tools.get("propose_plan")!.refused!({ principal: A3, integration: "alpha", idempotencyKey: `early-${why}`, args: {} }, why);
  assert.deepEqual(await s.call(A3, "propose_plan", { plan: plan() }, "same-id"), REFUSED);
  assert.equal(records(), before, "a refused proposal where Team is off records nothing");
  // The one write left of the two a minute is still there, under the very id a proposal used.
  assert.equal((await s.call(A3, "claim_task", { task: "d" }, "same-id")).state, "active");
  assert.equal((await s.call(A3, "claim_task", { task: "d" })).code, "rate");

  // Where Team is on, a loop of refused proposals is held to the same number a minute, counted on its own.
  s.claims.setSettings(s.ids.P1, { limits: { writesPerMinute: 2 } });
  s.tick(60_000);
  assert.deepEqual([await s.propose(A2), await s.propose(A2)], [REFUSED, REFUSED]);
  assert.equal((await s.propose(A2)).code, "rate");
  s.tools.get("propose_plan")!.refused!({ principal: A2, integration: "alpha", idempotencyKey: "early", args: {} }, "access");
  assert.equal((await s.call(A2, "claim_task", { task: "a" })).ok, true);
  assert.equal((await s.call(A2, "claim_task", { task: "b" })).ok, true);
  assert.equal((await s.call(A2, "claim_task", { task: "b" })).code, "rate");
  // And the other way: a leader that used up its ordinary writes can still propose.
  for (let i = 0; i < 3; i++) await s.call(A1, "claim_task", { task: "none" });
  assert.equal((await s.call(A1, "claim_task", { task: "none" })).code, "rate");
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
  // A minute later there is room again, and housekeeping keeps no charge that no longer counts.
  s.tick(60_000);
  assert.deepEqual(await s.propose(A2), REFUSED);
  s.tick(60_000);
  s.claims.sweep();
  assert.equal(s.count("SELECT count(*) AS n FROM team_plan_calls"), 0);
});

test("a new proposal replaces the leader's earlier undecided one; revision numbers are never reused", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(A1);
  const first = s.waiting(run.id);
  await s.propose(A1, plan({ workstream: { create: { name: "Importer two", purpose: "" } } }));
  const second = s.waiting(run.id);
  assert.deepEqual([first.revision, second.revision], [1, 2]);
  assert.deepEqual([s.plans.plan(first.id)!.state, s.plans.plan(first.id)!.reason], ["superseded", "newer-revision"]);
  // Storage: no revision number twice, none out of order, nothing decided when written, nothing deleted or rewritten.
  const insert = (revision: number, state = "proposed") =>
    s.db
      .prepare(
        "INSERT INTO team_plans(id, run, revision, state, author, proposal, proposed_at, decided_at, reason) VALUES (?, ?, ?, ?, 'owner', '{}', 1, ?, ?)",
      )
      .run(`x${revision}${state}`, run.id, revision, state, state === "proposed" ? null : 1, state === "superseded" ? "r" : null);
  assert.throws(() => insert(2), /next number in its run/);
  assert.throws(() => insert(5), /next number in its run/);
  assert.throws(() => insert(3, "declined"), /proposed when it is written/);
  assert.throws(() => insert(3), /UNIQUE constraint failed/, "one revision waits for the owner");
  assert.throws(() => s.db.prepare("DELETE FROM team_plans WHERE id = ?").run(first.id), /is kept/);
  assert.throws(() => s.db.prepare("UPDATE team_plans SET state = 'proposed', reason = NULL, decided_at = NULL WHERE id = ?").run(first.id), /never changes/);
  assert.throws(() => s.db.prepare("UPDATE team_plans SET proposal = '{}' WHERE id = ?").run(second.id), /never changes/);
  assert.throws(
    () =>
      s.db
        .prepare(
          "INSERT INTO team_plans(id, run, revision, state, author, author_session, author_designation, proposal, proposed_at) VALUES ('y', ?, 3, 'proposed', 'session', 'alpha:a2', 'nobody', '{}', 1)",
        )
        .run(run.id),
    /whose live designation leads the run/,
  );
  assert.throws(
    () => s.db.prepare("UPDATE team_plans SET proposal = ? WHERE id = ?").run(JSON.stringify({ pad: "x".repeat(TEAM_LIMITS.planBytes) }), second.id),
    /never changes|CHECK constraint failed/,
  );
});

test("a proposal names the plan request it answers, the run and the designation; a delayed one is refused and stores nothing", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  s.claims.setSettings(s.ids.P1, { limits: { writesPerMinute: 600 } });
  // The leader reads both ids with the goal.
  const shown = (await s.call(A1, "list_tasks")).run as { id: string; designation: string; goal: string };
  assert.deepEqual([shown.id, shown.designation, shown.goal], [run.id, leader, "Ship the importer."]);
  // Naming neither, one, the two swapped, or something that is no id of its own: the fixed answer, and nothing stored.
  for (const named of [
    {},
    { run: run.id },
    { designation: leader },
    { run: leader, designation: run.id },
    { run: 7, designation: null },
    { run: run.id, designation: "no-such" },
    { run: "no-such", designation: leader },
  ])
    assert.deepEqual(await s.propose(A1, plan(), named), REFUSED, JSON.stringify(named));
  assert.equal(s.plans.list(run.id).length, 0);
  // Another session that names the leader's run and designation is refused like any other: the designation isn't its own.
  assert.deepEqual(await s.propose(A2, plan(), { run: run.id, designation: leader }), REFUSED);

  // The owner appoints another leader and then the first session again: the run is led by a new designation of the
  // same session. A proposal written under the earlier designation arrives late.
  const between = await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER);
  const again = await s.claims.designate(s.ids.P1, "alpha:a1", TEAM_LEADER);
  assert.deepEqual([between.replaced, again.replaced, s.runs.run(run.id)!.leader], [[leader], [between.designation], again.designation]);
  assert.notEqual(again.designation, leader);
  assert.deepEqual(await s.propose(A1, plan(), { run: run.id, designation: leader }), REFUSED);
  assert.equal(s.plans.list(run.id).length, 0, "the earlier designation's proposal isn't taken under the new one");
  assert.deepEqual(await s.propose(A1, plan(), { run: run.id, designation: again.designation }), { ok: true, state: "received" });
  assert.deepEqual(s.waiting(run.id).author, { session: "alpha:a1", designation: again.designation });
  // The write records the designation it was made under.
  assert.deepEqual(
    { ...(s.db.prepare("SELECT designation, outcome FROM work_events WHERE action = 'propose' ORDER BY seq DESC LIMIT 1").get() as object) },
    { designation: again.designation, outcome: "received" },
  );

  // A request id is bound to the run and the designation as well as to the plan.
  const kept = await s.call(A1, "propose_plan", { run: run.id, designation: again.designation, plan: plan() }, "bound");
  assert.deepEqual(kept, { ok: true, state: "received" });
  const reused = await s.call(A1, "propose_plan", { run: "another", designation: again.designation, plan: plan() }, "bound");
  assert.deepEqual([reused.ok, reused.code], [false, "request-reused"]);

  // The run ends and the owner starts another, with another goal. A proposal written for the first arrives late.
  s.runs.stop(run.id);
  const second = s.runs.start(s.ids.P1, { goal: "Something else.", leader: again.designation });
  assert.deepEqual(await s.propose(A1, plan(), { run: run.id, designation: again.designation }), REFUSED);
  assert.equal(s.plans.list(second.id).length, 0, "a proposal for the first run doesn't land in the second");
  assert.equal(s.plans.needsPlan(second.id), true);
  // So is a retry of the request the first run took: its run isn't the one open now, and it isn't replayed.
  assert.deepEqual(await s.call(A1, "propose_plan", { run: run.id, designation: again.designation, plan: plan() }, "bound"), REFUSED);
  assert.equal(s.plans.list(second.id).length, 0);
  // Naming the run that is open now, it proposes.
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
  assert.equal(s.plans.list(second.id).length, 1);
});

test("a revision the owner wrote waits for the owner alone: the leader's next proposal is refused and replaces nothing", async () => {
  const s = setup();
  const { run } = await s.started();
  const view = async () =>
    (await s.call(A1, "list_tasks")).run as { needsPlan: boolean; mayPropose: boolean; plan: { revision: number; state: string } | null };
  assert.deepEqual(await view().then((v) => [v.needsPlan, v.mayPropose, v.plan]), [true, true, null]);
  await s.propose(A1);
  // Its own undecided proposal: it may replace it.
  assert.deepEqual(await view().then((v) => [v.needsPlan, v.mayPropose, v.plan]), [false, true, { revision: 1, state: "proposed" }]);
  const owned = s.plans.edit(s.waiting(run.id).id, 1, plan({ workstream: { create: { name: "Owner's lane", purpose: "" } } }));
  assert.deepEqual(await view().then((v) => [v.needsPlan, v.mayPropose, v.plan]), [false, false, { revision: 2, state: "proposed" }]);
  // Whatever it sends, a plan that could be taken or one that couldn't: the fixed answer, and the owner's revision waits as it was.
  const stored = JSON.stringify(s.db.prepare("SELECT * FROM team_plans ORDER BY revision").all());
  assert.deepEqual(await s.propose(A1, plan({ workstream: { create: { name: "Leader again", purpose: "" } } })), REFUSED);
  assert.deepEqual(await s.propose(A1, { nonsense: true }), REFUSED);
  assert.equal(JSON.stringify(s.db.prepare("SELECT * FROM team_plans ORDER BY revision").all()), stored);
  assert.deepEqual([s.plans.plan(owned.id)!.state, s.waiting(run.id).id], ["proposed", owned.id]);
  // The owner's own next edit replaces the owner's revision, and the owner approves what they wrote.
  const again = s.plans.edit(owned.id, 2, plan({ tasks: [task("only")] }));
  assert.deepEqual([s.plans.plan(owned.id)!.state, again.revision, again.author], ["superseded", 3, "owner"]);
  assert.deepEqual(await s.propose(A1), REFUSED);
  assert.equal(s.plans.approve(again.id, 3).state, "approved");
  assert.deepEqual(
    s.runs.tasks(run.id).map((t) => t.key),
    ["only"],
  );
  assert.equal((await view()).mayPropose, false);

  // The owner declines their own revision instead: the request is open again, and the leader proposes.
  const t = setup();
  const other = await t.started();
  await t.propose(A1);
  const mine = t.plans.edit(t.waiting(other.run.id).id, 1, plan());
  assert.deepEqual(await t.propose(A1), REFUSED);
  t.plans.decline(mine.id, 2);
  const reopened = (await t.call(A1, "list_tasks")).run as { needsPlan: boolean; mayPropose: boolean };
  assert.deepEqual([reopened.needsPlan, reopened.mayPropose], [true, true]);
  assert.deepEqual(await t.propose(A1), { ok: true, state: "received" });
  assert.deepEqual(
    t.plans.list(other.run.id).map((p) => [p.revision, p.state, p.author === "owner" ? "owner" : "leader"]),
    [
      [3, "proposed", "leader"],
      [2, "declined", "owner"],
      [1, "superseded", "leader"],
    ],
  );
});

// ---- what the leader reads ----

test("the leader reads its run's goal and its own project's workstreams with their purpose, except those hidden from agents", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  const visible = s.stream(s.ids.P1, "Importer");
  const hidden = s.stream(s.ids.P1, "Payroll secrets");
  const archived = s.stream(s.ids.P1, "Old lane");
  s.streams.apply({ action: "archive", expectedRevision: s.streams.snapshot().revision, workstream: archived });
  const elsewhere = s.stream(s.ids.P2, "Other project lane");
  assert.deepEqual(s.plans.describeWorkstream(visible, { purpose: "  Bring the old records in.  " }), {
    id: visible,
    name: "Importer",
    purpose: "Bring the old records in.",
    hiddenFromAgents: false,
  });
  assert.equal(s.plans.describeWorkstream(hidden, { purpose: "Salaries.", hideFromAgents: true }).hiddenFromAgents, true);
  assert.equal(
    code(() => s.plans.describeWorkstream(visible, { purpose: "x".repeat(201) })),
    "invalid",
  );
  assert.equal(
    code(() => s.plans.describeWorkstream(visible, { purpose: "two\nlines" })),
    "invalid",
  );
  assert.equal(
    code(() => s.plans.describeWorkstream(visible, { purpose: "half \udc00 a pair" })),
    "invalid",
  );
  assert.equal(
    code(() => s.plans.describeWorkstream("nope", { purpose: "p" })),
    "unknown",
  );
  assert.throws(
    () => s.db.prepare("INSERT INTO team_workstream_notes(workstream, purpose, hidden, updated_at) VALUES ('nope', '', 0, 1)").run(),
    /a workstream that exists/,
  );
  // The owner's own list holds every one, hidden or not, with what was written.
  assert.deepEqual(
    s.plans.workstreams(s.ids.P1).map((w) => [w.name, w.purpose, w.state, w.hiddenFromAgents]),
    [
      ["Importer", "Bring the old records in.", "active", false],
      ["Payroll secrets", "Salaries.", "active", true],
      ["Old lane", "", "archived", false],
    ],
  );
  const listed = await s.call(A1, "list_tasks");
  assert.deepEqual(listed.run, {
    id: run.id,
    designation: leader,
    goal: "Ship the importer.",
    // The owner started this run, so the goal is the owner's own words.
    goalBy: "owner",
    state: "running",
    needsPlan: true,
    mayPropose: true,
    plan: null,
    workstreams: [{ id: visible, name: "Importer", purpose: "Bring the old records in." }],
    mayCreateWorkstream: true,
    limits: { tasks: 20, criteria: 20, key: PLAN_KEY_LIMIT },
  });
  // A plan may name the hidden one, an archived one, another project's or none at all: the answer is the same, and
  // nothing the leader or anyone else can read afterwards shows any of them.
  const answers = [];
  for (const existing of [visible, hidden, archived, elsewhere, "no-such-workstream"]) answers.push(await s.propose(A1, plan({ workstream: { existing } })));
  for (const answer of answers) assert.deepEqual(answer, { ok: true, state: "received" });
  // (Named by an id it could not have read here: the owner is told on the card that the workstream is hidden.)
  const named = s.plans.list(run.id).find((p) => "existing" in p.proposal.workstream && p.proposal.workstream.existing === hidden)!;
  assert.deepEqual(
    (await s.plans.card(named.id)).notes.map((n) => n.code),
    ["workstream-hidden"],
  );
  const read = [
    JSON.stringify(await s.call(A1, "list_tasks")),
    JSON.stringify(await s.call(A2, "list_tasks")),
    JSON.stringify(await s.call(A3, "list_tasks")),
    JSON.stringify(answers),
  ].join("\n");
  for (const secret of [hidden, "Payroll secrets", "Salaries", archived, "Old lane", elsewhere, "Other project lane"])
    assert.ok(!read.includes(secret), `no agent reads ${secret}`);
  assert.deepEqual(((await s.call(A1, "list_tasks")).run as { plan: unknown }).plan, { revision: 5, state: "proposed" });
  // The owner's card says what stands in the way, and approval is refused with nothing created.
  const card = await s.plans.card(s.waiting(run.id).id);
  assert.deepEqual([card.approvable, card.conflicts.map((c) => c.code)], [false, ["workstream-unknown"]]);
  assert.equal(
    code(() => s.plans.approve(card.plan.id, 5)),
    "plan-conflict",
  );
  // Unhidden, the leader reads it.
  s.plans.describeWorkstream(hidden, { hideFromAgents: false });
  assert.deepEqual(
    ((await s.call(A1, "list_tasks")).run as { workstreams: Array<{ name: string }> }).workstreams.map((w) => w.name),
    ["Importer", "Payroll secrets"],
  );
});

// ---- approval ----

test("approval creates exactly the tasks the owner was shown, with their dependencies, in the new workstream, as the run's tasks", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(
    A1,
    plan({
      tasks: [
        task("parse", { agent: "alpha:a2", reviewer: "beta:b2" }),
        task("store", { dependencies: ["parse"], acceptance: ["rows stored", "no duplicates"] }),
        task("report", { dependencies: ["store", "parse"], ownerOnly: true }),
      ],
    }),
  );
  const card = await s.plans.card(s.waiting(run.id).id);
  assert.deepEqual([card.approvable, card.conflicts, card.workstream], [true, [], { kind: "create", name: "Importer", purpose: "Bring the old records in." }]);
  const tasksBefore = s.count("SELECT count(*) AS n FROM work_tasks");
  const designations = s.count("SELECT count(*) AS n FROM work_designations");
  const approved = s.plans.approve(card.plan.id, card.plan.revision);
  assert.deepEqual([approved.state, approved.tasks, approved.decidedAt !== null], ["approved", card.taskIds, true]);
  assert.deepEqual(card.taskIds, { parse: planTaskId(run.id, "parse"), store: planTaskId(run.id, "store"), report: planTaskId(run.id, "report") });
  const id = (key: string) => card.taskIds[key];
  const created = s.ws.tasks().filter((t) => t.project === s.ids.P1);
  assert.equal(s.count("SELECT count(*) AS n FROM work_tasks"), tasksBefore + 3);
  assert.deepEqual(
    created.map((t) => [t.id, t.title, t.objective, t.acceptance, t.dependencies, t.status, t.assignee, t.revision]).sort(),
    [
      [id("parse"), "Task parse", "Do parse.", ["parse works"], [], "open", null, 1],
      [id("report"), "Task report", "Do report.", ["report works"], [id("store"), id("parse")], "open", null, 1],
      [id("store"), "Task store", "Do store.", ["rows stored", "no duplicates"], [id("parse")], "open", null, 1],
    ].sort(),
  );
  // The workstream is the owner's, made by the owner's own path, with the purpose the plan gave it.
  const streams = s.plans.workstreams(s.ids.P1);
  assert.deepEqual(
    streams.map((w) => [w.id, w.name, w.purpose, w.state, w.hiddenFromAgents]),
    [[approved.workstream, "Importer", "Bring the old records in.", "active", false]],
  );
  assert.deepEqual(
    s.streams
      .snapshot()
      .tasks.map((p) => [p.task, p.workstream, p.applies])
      .sort(),
    [id("parse"), id("report"), id("store")].map((t) => [t, approved.workstream, true]),
  );
  // Each is one of the run's tasks at the revision created, with whom the plan named and the plan's owner-only mark.
  assert.deepEqual(
    s.runs
      .tasks(run.id)
      .map((t) => [t.key, t.task, t.revision, t.agent, t.reviewer, t.needsOwner])
      .sort(),
    [
      ["parse", id("parse"), 1, "alpha:a2", "beta:b2", []],
      ["report", id("report"), 1, null, null, ["plan"]],
      ["store", id("store"), 1, null, null, []],
    ],
  );
  for (const key of ["parse", "store", "report"]) assert.equal(approvedRunTaskOf(s.db, id(key))?.run.id, run.id);
  // Approving designates nobody, offers nothing and claims nothing.
  assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), designations);
  assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
  assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
  assert.deepEqual(
    s.runs.events(run.id).map((e) => e.action),
    ["start", "plan-approve"],
  );
  assert.equal(s.plans.needsPlan(run.id), false);
  // The leader reads the plan as approved and its tasks in list_tasks; a further proposal is refused by its own run's state.
  const listed = await s.call(A1, "list_tasks");
  assert.deepEqual((listed.run as { plan: unknown; needsPlan: boolean }).plan, { revision: 1, state: "approved" });
  assert.equal((listed.tasks as unknown[]).length, 3);
  const again = await s.propose(A1);
  assert.deepEqual([again.ok, again.code], [false, "plan-approved"]);
  assert.throws(
    () =>
      s.db
        .prepare("INSERT INTO team_plans(id, run, revision, state, author, proposal, proposed_at) VALUES ('late', ?, 2, 'proposed', 'owner', '{}', 1)")
        .run(run.id),
    /has no approved plan/,
  );
});

test("approving twice, approving an earlier revision and approving another revision number change nothing and say why", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(A1);
  const first = s.waiting(run.id);
  await s.propose(A1, plan({ workstream: { create: { name: "Second", purpose: "" } } }));
  const second = s.waiting(run.id);
  const refusedUnchanged = (fn: () => unknown, expected: string, why: RegExp) => {
    const before = s.written();
    assert.throws(fn, (error) => error instanceof ClaimError && error.code === expected && why.test(error.message), expected);
    assert.equal(s.written(), before, `${expected} wrote nothing`);
  };
  // The earlier revision, by its own id and number.
  refusedUnchanged(() => s.plans.approve(first.id, 1), "plan-superseded", /newer revision/);
  // The waiting plan under a revision number the owner wasn't shown.
  refusedUnchanged(() => s.plans.approve(second.id, 1), "plan-changed", /isn't the revision you were shown/);
  refusedUnchanged(() => s.plans.approve(second.id, "2"), "plan-changed", /isn't the revision/);
  refusedUnchanged(() => s.plans.approve("nope", 2), "unknown", /no such plan/);
  refusedUnchanged(() => s.plans.decline(first.id, 1), "plan-superseded", /Nothing changed/);
  refusedUnchanged(() => s.plans.edit(first.id, 1, plan()), "plan-superseded", /Nothing changed/);
  const approved = s.plans.approve(second.id, 2);
  assert.equal(approved.state, "approved");
  assert.equal(s.count("SELECT count(*) AS n FROM work_tasks"), 3);
  // A second approval of the same revision.
  refusedUnchanged(() => s.plans.approve(second.id, 2), "plan-approved", /approved already/);
  refusedUnchanged(() => s.plans.decline(second.id, 2), "plan-approved", /approved already/);
  refusedUnchanged(() => s.plans.edit(second.id, 2, plan()), "plan-approved", /approved already/);
  assert.equal(s.count("SELECT count(*) AS n FROM work_tasks"), 3);
  assert.equal(s.count("SELECT count(*) AS n FROM workstreams"), 1);
  // Storage holds one approved plan a run.
  assert.equal(s.count("SELECT count(*) AS n FROM team_plans WHERE run = ? AND state = 'approved'", run.id), 1);
});

test("a failure in the middle of approval leaves nothing: no workstream, no task, no dependency, no run task", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(A1);
  const waiting = s.waiting(run.id);
  const before = s.written();
  // After the workstream, the tasks and their places are written, and one run task: the engine stops.
  const record = s.runs.recordTask.bind(s.runs);
  let calls = 0;
  s.runs.recordTask = (...args: Parameters<TeamRuns["recordTask"]>) => {
    if (++calls === 2) throw new Error("the engine stopped");
    record(...args);
  };
  assert.throws(() => s.plans.approve(waiting.id, 1), /the engine stopped/);
  assert.equal(calls, 2);
  assert.equal(s.written(), before);
  assert.equal(s.db.isTransaction, false);
  // Before any task exists.
  const create = s.ws.createWithin.bind(s.ws);
  s.ws.createWithin = () => {
    throw new Error("the disk is full");
  };
  assert.throws(() => s.plans.approve(waiting.id, 1), /the disk is full/);
  assert.equal(s.written(), before);
  // A task the owner's own create refuses refuses the whole approval, in the owner's words.
  s.ws.createWithin = (raw, at) => create([...(raw as unknown[]), { id: "Not An Id" }], at);
  assert.equal(
    code(() => s.plans.approve(waiting.id, 1)),
    "plan-conflict",
  );
  assert.equal(s.written(), before);
  assert.equal(s.announced(), 0);
  // With the fault gone the same revision is approved whole.
  s.runs.recordTask = record;
  s.ws.createWithin = create;
  assert.equal(s.plans.approve(waiting.id, 1).state, "approved");
  assert.deepEqual([s.count("SELECT count(*) AS n FROM work_tasks"), s.count("SELECT count(*) AS n FROM team_run_tasks")], [3, 3]);
  assert.equal(s.announced(), 1);
  assert.throws(() => s.ws.createWithin([], 1), /inside the caller's write transaction/);
  assert.throws(() => s.streams.ownerWithin(1), /inside the caller's write transaction/);
  assert.throws(() => s.claims.delegateWithin("x", "y", null, 1), /inside the approval's transaction/);
});

test("a name conflict is shown to the owner and blocks approval; the leader's answer is the same as for a plan with none", async () => {
  const s = setup();
  s.stream(s.ids.P1, "Importer");
  const { run } = await s.started();
  const clean = await s.propose(A1, plan({ workstream: { create: { name: "Fresh", purpose: "" } } }));
  const conflicting = await s.propose(A1, plan());
  assert.deepEqual(conflicting, clean);
  assert.deepEqual(conflicting, { ok: true, state: "received" });
  const card = await s.plans.card(s.waiting(run.id).id);
  assert.equal(card.approvable, false);
  assert.deepEqual(
    card.conflicts.map((c) => [c.code, c.message]),
    [["workstream-name", 'An active workstream in this project is already named "Importer".']],
  );
  const before = s.written();
  assert.throws(
    () => s.plans.approve(card.plan.id, card.plan.revision),
    (error) => error instanceof ClaimError && error.code === "plan-conflict" && /already named "Importer"/.test(error.message),
  );
  assert.equal(s.written(), before);
  // A task id that is taken is the same kind of conflict: shown on the card, by key.
  s.ws.create([{ id: planTaskId(run.id, "store"), title: "Mine", objective: "o", acceptance: ["a"], project: s.ids.P1 }]);
  const taken = await s.propose(A1, plan({ workstream: { create: { name: "Fresh", purpose: "" } } }));
  assert.deepEqual(taken, clean);
  const second = await s.plans.card(s.waiting(run.id).id);
  assert.deepEqual(
    second.conflicts.map((c) => [c.code, c.key]),
    [["task-id", "store"]],
  );
  assert.equal(
    code(() => s.plans.approve(second.plan.id, second.plan.revision)),
    "plan-conflict",
  );
  // The owner edits the plan: a new revision, the owner's, in place of the leader's. It approves nothing by itself.
  const edited = s.plans.edit(
    second.plan.id,
    second.plan.revision,
    plan({ workstream: { create: { name: "Fresh", purpose: "" } }, tasks: [task("parse"), task("keep", { dependencies: ["parse"] })] }),
  );
  assert.deepEqual([edited.revision, edited.state, edited.author], [second.plan.revision + 1, "proposed", "owner"]);
  assert.equal(s.plans.plan(second.plan.id)!.state, "superseded");
  assert.equal(
    code(() => s.plans.edit(edited.id, edited.revision, { ...plan(), tasks: [] })),
    "invalid",
  );
  const third = await s.plans.card(edited.id);
  assert.deepEqual([third.approvable, third.conflicts], [true, []]);
  assert.equal(s.plans.approve(edited.id, edited.revision).state, "approved");
  assert.deepEqual(
    s.runs.tasks(run.id).map((t) => t.key),
    ["parse", "keep"],
  );
});

test("the card's conflicts are the create's own refusals: a plan the card calls approvable is one approval takes", async () => {
  /** What the card says of a plan, and what approving it then does: refused with that conflict's words, or taken. */
  const both = async (s: ReturnType<typeof setup>, run: string) => {
    const waiting = s.waiting(run);
    const card = await s.plans.card(waiting.id);
    const before = s.written();
    let refused: string | null = null;
    try {
      s.plans.approve(waiting.id, waiting.revision);
    } catch (error) {
      assert.ok(error instanceof ClaimError && error.code === "plan-conflict");
      refused = error.message;
      assert.equal(s.written(), before, "a refused approval writes nothing");
    }
    assert.equal(card.approvable, refused === null);
    if (refused !== null) assert.ok(refused.startsWith(card.conflicts[0].message), `${refused} / ${card.conflicts[0].message}`);
    return card.conflicts.map((c) => c.code);
  };
  // A project with no room for one more active workstream.
  const full = setup();
  const first = await full.started();
  for (let i = 0; i < WORKSTREAM_LIMITS.workstreams; i++) full.stream(full.ids.P1, `Lane ${i}`);
  assert.deepEqual(await full.propose(A1), { ok: true, state: "received" });
  assert.deepEqual(await both(full, first.run.id), ["workstream-refused"]);
  // A name the owner's create doesn't store as written. A proposal with one is refused; one stored before it was
  // (or written by anything else) still meets the create's own refusal on the card and at approval.
  const odd = setup();
  const second = await odd.started();
  const half = plan({ workstream: { create: { name: "Half \ud800", purpose: "" } } });
  assert.equal((await odd.propose(A1, half)).code, "invalid");
  assert.deepEqual(await odd.propose(A1), { ok: true, state: "received" });
  odd.stored(odd.waiting(second.run.id).id, half);
  assert.deepEqual(await both(odd, second.run.id), ["workstream-refused"]);
  // A board with no room for all of the plan's tasks, and then with room for exactly them.
  const board = setup();
  const third = await board.started();
  const filler = (from: number, to: number) => {
    for (let at = from; at < to; at += TASK_LIMITS.importTasks)
      board.ws.create(
        Array.from({ length: Math.min(TASK_LIMITS.importTasks, to - at) }, (_, i) => ({ id: `f${at + i}`, title: "F", objective: "o", acceptance: ["a"] })),
      );
  };
  filler(0, TASK_LIMITS.tasks - 3);
  await board.propose(A1, plan({ tasks: [task("a"), task("b"), task("c"), task("d")] }));
  assert.deepEqual(await both(board, third.run.id), ["tasks-refused"]);
  await board.propose(A1, plan({ tasks: [task("a"), task("b"), task("c")] }));
  assert.deepEqual(await both(board, third.run.id), []);
});

test("the owner declines a plan: nothing is created, and the run needs a plan again", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(A1);
  const waiting = s.waiting(run.id);
  const declined = s.plans.decline(waiting.id, 1);
  assert.deepEqual([declined.state, declined.reason], ["declined", null]);
  assert.equal(s.count("SELECT count(*) AS n FROM work_tasks"), 0);
  assert.equal(s.plans.needsPlan(run.id), true);
  assert.equal(s.plans.waitingFor(run.id), null);
  assert.equal(
    code(() => s.plans.approve(waiting.id, 1)),
    "plan-declined",
  );
  // The leader proposes again: the next revision.
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
  assert.equal(s.waiting(run.id).revision, 2);
});

// ---- stale ----

test("a leader removed before approval: its undecided proposal is stale in the same decision, and approving it creates nothing", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  await s.propose(A1);
  const waiting = s.waiting(run.id);
  s.claims.removeDesignation(leader);
  const stale = s.plans.plan(waiting.id)!;
  assert.deepEqual([stale.state, stale.reason, stale.decidedAt !== null], ["stale", "leader-changed", true]);
  assert.equal(s.runs.run(run.id)!.leader, null);
  const before = s.written();
  assert.throws(
    () => s.plans.approve(waiting.id, 1),
    (error) => error instanceof ClaimError && error.code === "plan-stale" && /no longer stands/.test(error.message),
  );
  assert.equal(s.written(), before);
  assert.equal(s.count("SELECT count(*) AS n FROM work_tasks"), 0);
  // A run without a leader needs no plan from anyone: there is nobody to ask.
  assert.equal(s.plans.needsPlan(run.id), false);
  assert.deepEqual(await s.propose(A1), REFUSED);
});

test("a replaced leader: the run passes to the new one, the old one's proposal is stale and its calls get the fixed answer", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  await s.propose(A1);
  const waiting = s.waiting(run.id);
  const next = await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER);
  assert.deepEqual(next.replaced, [leader]);
  assert.equal(s.runs.run(run.id)!.leader, next.designation);
  assert.deepEqual([s.plans.plan(waiting.id)!.state, s.plans.plan(waiting.id)!.reason], ["stale", "leader-changed"]);
  assert.deepEqual(await s.propose(A1), REFUSED);
  assert.equal("run" in (await s.call(A1, "list_tasks")), false);
  assert.equal(
    code(() => s.plans.approve(waiting.id, 1)),
    "plan-stale",
  );
  assert.equal(s.plans.needsPlan(run.id), true);
  // The new leader proposes the next revision; the stale one stays as it is.
  assert.deepEqual(await s.propose(A2), { ok: true, state: "received" });
  assert.deepEqual(
    s.plans.list(run.id).map((p) => [p.revision, p.state]),
    [
      [2, "proposed"],
      [1, "stale"],
    ],
  );
  // The owner names another leader for the run directly: the same rule, at that decision's own time.
  const other = (await s.claims.designate(s.ids.P1, "alpha:a1", TEAM_LEADER)).designation;
  assert.deepEqual([s.runs.run(run.id)!.leader, s.plans.list(run.id)[0].state], [other, "stale"]);
});

test("a revision the owner wrote doesn't go stale when the leader changes, and is approved without one", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  await s.propose(A1);
  const proposed = s.waiting(run.id);
  const owned = s.plans.edit(proposed.id, 1, plan({ workstream: { create: { name: "Owner's lane", purpose: "" } } }));
  s.claims.removeDesignation(leader);
  assert.deepEqual([s.plans.plan(owned.id)!.state, s.plans.plan(proposed.id)!.state], ["proposed", "superseded"]);
  const card = await s.plans.card(owned.id);
  assert.equal(card.approvable, true);
  assert.equal(s.plans.approve(owned.id, owned.revision).state, "approved");
  assert.equal(s.count("SELECT count(*) AS n FROM team_run_tasks WHERE run = ?", run.id), 3);
  // A run that ends takes any undecided revision with it, the owner's included.
  const t = setup();
  const second = await t.started();
  await t.propose(A1);
  const mine = t.plans.edit(t.waiting(second.run.id).id, 1, plan());
  t.runs.stop(second.run.id);
  assert.deepEqual([t.plans.plan(mine.id)!.state, t.plans.plan(mine.id)!.reason], ["stale", "run-ended"]);
  assert.equal(
    code(() => t.plans.approve(mine.id, mine.revision)),
    "plan-stale",
  );
});

// ---- a leader of one workstream ----

test("the scoped route refuses opt-in on the intermediate project index", async () => {
  const s = setup();
  s.db.exec("DROP INDEX team_runs_one_per_scope; CREATE UNIQUE INDEX team_runs_one_open ON team_runs(project) WHERE state<>'ended'");
  s.claims.setSettings(s.ids.P1, { team: "ask", mode: "ask" });
  const server = await serve(s);
  try {
    const answer = await server.scoped({ action: "execution", project: s.ids.P1, mode: "workstreams", revision: 0 });
    assert.equal(answer.status, 409);
    assert.equal(((await answer.json()) as { code: string }).code, "unsupported");
    assert.equal(s.runs.execution(s.ids.P1).mode, "single");
  } finally {
    await server.close();
    s.db.close();
  }
});

test("a no-run recipient cannot redirect owner replies through a different run or reuse stale absence", async () => {
  const s = setup({ receipts: true });
  const { claims, runs, db } = s,
    project = s.ids.P1;
  claims.setSettings(project, { team: "ask", mode: "ask" });
  runs.setExecution(project, "workstreams", 0);
  const a = s.stream(project, "A"),
    b = s.stream(project, "B"),
    key = "alpha:a1";
  const current = (scope: string) => runs.execution(project).targets.find((t) => t.scope === scope)!;
  const grant = (scope: string) => claims.designate(project, key, TEAM_LEADER, { scope, verify: () => IDENTITY });
  const owner = claims.replying(key)!;
  assert.ok(owner);
  await grant(a);
  await grant(b);
  const start = () => runs.start(project, { scope: b, goal: "B only", leader: current(b).designation, epoch: current(b).epoch });
  assert.equal(code(start), "participant-unavailable");
  owner();
  const old = current(a);
  assert.equal(leadingRefusal(runs, old, key), null);
  const run = start();
  assert.ok(leadingRefusal(runs, old, key));
  assert.equal(current(a).session, null);
  assert.throws(() => claims.replying(key, old), /leader changed/);
  assert.equal(s.count("SELECT count(*) n FROM team_prompt_handoffs"), 0);
  const target = current(b);
  const one = claims.replying(key, target)!;
  const two = claims.replying(key, target)!;
  db.prepare("INSERT INTO turn_records(session,started_at,ended_at,ended,closed_by) VALUES(?,1,2,'finished','log')").run(key);
  one("first");
  two("second");
  const unconfirmed = runs.execution(project).unresolved!;
  assert.equal(unconfirmed.length, 2);
  assert.ok(unconfirmed.every((h) => h.run === run.id));
  runs.stop(run.id);
  assert.ok(leadingRefusal(runs, old, key));
  assert.equal(current(a).session, null);
  assert.throws(() => claims.replying(key, current(a)), /leader changed/);
  assert.equal(code(start), "participant-unavailable");
  for (const h of unconfirmed) await runs.resolveHandoff(project, h.id);
  assert.equal(current(a).session, key);
  const dormantB = current(b);
  const uncertain = claims.replying(key, current(a))!;
  assert.equal(runs.matchesTarget(current(a), key), true);
  uncertain(undefined, true);
  assert.equal(code(start), "participant-unavailable");
  assert.equal(current(b).session, null);
  assert.ok(leadingRefusal(runs, dormantB, key));
  assert.throws(() => claims.replying(key, dormantB), /leader changed/);
  await runs.resolveHandoff(project, runs.execution(project).unresolved![0].id);
  const ready = current(b);
  assert.equal(ready.session, key);
  const sent = claims.replying(key, ready)!;
  assert.equal(leadingRefusal(runs, ready, key), null);
  sent();
  db.close();
});

test("workstream migration preserves a paused leaderless legacy run, debits and 55 prior goals, refuses downgrade and rolls back only when idle", () => {
  const before = MIGRATIONS.filter((m) => m.version < 46);
  const db = openDb(":memory:", before);
  recordRoles(db, BASE_ROLES);
  const placed = new Projects(db);
  placed.register(P1);
  placed.register(P2);
  const project = placed.placeUncached(P1)!.project!.id;
  db.prepare(`INSERT INTO work_project_settings(project,mode,acceptance,offers,review_separation,review_trust,team,limits,updated_at)
    VALUES (?,'ask','owner','designated','session','corroborated','ask','{}',1)`).run(project);
  const leader = "22222222-2222-4222-8222-222222222222";
  db.prepare(`INSERT INTO work_designations(id,project,session,integration,role,label,schema,actions,exclusive,state,created_at,scope,scope_identity)
    SELECT ?,?,'alpha:a1','alpha',id,label,schema,actions,exclusive,'live',1,'',NULL FROM work_roles WHERE id='leader-2'`).run(leader, project);
  for (let i = 1; i <= 56; i++) {
    db.prepare(`INSERT INTO team_runs(id,project,leader,goal,state,turn_limit,started_at) VALUES(?,?,?,?,'running',12,?)`).run(
      "r" + i,
      project,
      leader,
      "old goal " + i,
      i,
    );
    if (i < 56) db.prepare("UPDATE team_runs SET state='ended',reason='stopped',ended_at=? WHERE id=?").run(i, "r" + i);
  }
  db.exec(`INSERT INTO team_turns(message,run,state,reserved_at) VALUES('old','r56','reserved',60);
    UPDATE team_turns SET state='uncertain',settled_at=61 WHERE message='old';
    UPDATE team_runs SET state='paused',leader=NULL,paused_at=62 WHERE id='r56'`);
  const snapshot = () =>
    JSON.stringify(
      ["team_runs", "team_turns", "work_designations", "work_project_settings"].map((name) => db.prepare("SELECT * FROM " + name + " ORDER BY 1").all()),
    );
  const original = snapshot();
  migrate(db);
  assert.equal(snapshot(), original);
  assert.throws(() => migrate(db, before), /newer/);
  const s = setup({ db });
  assert.equal(s.runs.execution(project).mode, "single");
  assert.equal(s.runs.execution(s.ids.P2).mode, "single");
  assert.equal(s.runs.openRun(project)?.leader, null);
  assert.equal(s.runs.openRun(project)?.turnsUsed, 1);
  assert.equal(
    code(() => s.runs.setExecution(project, "workstreams", 0)),
    "run-open",
  );
  s.runs.stop("r56");
  s.runs.setExecution(project, "workstreams", 0);
  assert.equal(s.runs.list(project, -1).length, 56);
  assert.equal(s.runs.list(project, -1).at(-1)?.goal, "old goal 1");
  assert.equal(s.runs.setExecution(project, "single", 1).revision, 2);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  db.close();
});

test("independent workstreams keep three goals, leaders, plan histories, reservations and budgets through a handover and stale actions", async () => {
  const s = setup();
  const project = s.ids.P1;
  const { claims, runs, db, plans } = s;
  claims.setSettings(project, { mode: "ask", team: "ask" });
  const first = await claims.designate(project, "alpha:a5", TEAM_LEADER);
  assert.deepEqual(runs.execution(project), { mode: "single", revision: 0, targets: [] });
  runs.setExecution(project, "workstreams", 0);
  const at = (scope: string | null) => runs.execution(project).targets.find((t) => t.scope === scope)!;
  const principals = [A1, A2, A4];
  const keys = ["alpha:a1", "alpha:a2", "alpha:a4"];
  const spans = [];
  for (const [i, person] of principals.entries()) {
    const scope = s.stream(project, "Workstream " + i);
    assert.equal(at(scope).session, null);
    const request = { kind: "grant" as const, project, scope, role: TEAM_LEADER, session: keys[i], epoch: at(scope).epoch };
    await claims.applyScope(claims.previewScope(request).token);
    const target = at(scope);
    const goal = "Goal " + i;
    assert.equal(leadingRefusal(runs, target, keys[i]), null);
    const run = runs.start(project, { goal, scope, leader: target.designation, epoch: target.epoch, turnLimit: i + 2 });
    assert.ok(leadingRefusal(runs, target, keys[i]));
    assert.ok(leadingRefusal(runs, { project, run: run.id }, keys[i]));
    assert.equal(at(scope).run, run.id);
    const named = { run: run.id, designation: run.leader };
    const proposal = plan({ workstream: { existing: scope }, tasks: [task("parse")] });
    assert.deepEqual(await s.propose(person, proposal, named), { ok: true, state: "received" });
    spans.push({ scope, person, named, proposal, goal, run, target: at(scope), one: s.waiting(run.id) });
  }
  assert.equal(runs.openRun(project), null);
  assert.equal(runs.list(project).length, 3);
  assert.equal(at(null).designation, first.designation);
  assert.equal(
    code(() => runs.setExecution(project, "single", 1)),
    "run-open",
  );
  for (const [i, x] of spans.entries()) {
    const view = (await s.call(x.person, "list_tasks")).run as { id: string; goal: string };
    assert.deepEqual([view.id, view.goal, x.run.turnLimit, x.one.revision], [x.run.id, x.goal, 2 + i, 1]);
    assert.equal(leadingRefusal(runs, x.target, keys[i]), null);
    assert.ok(leadingRefusal(runs, x.target, keys[(i + 1) % 3]));
    assert.equal(
      code(() => runs.start(project, { goal: x.goal, scope: x.scope, leader: x.run.leader, epoch: x.target.epoch })),
      "run-open",
    );
  }
  const [a, b, c] = spans;
  const oldOwner = claims.replying(keys[1])!;
  oldOwner("unknown-after-restart");
  const handoff = runs.execution(project).unresolved![0];
  assert.equal(handoff.session, keys[1]);
  assert.deepEqual(await s.propose(a.person, b.proposal, b.named), REFUSED);
  await s.propose(a.person, a.proposal, a.named);
  assert.equal(s.waiting(a.run.id).revision, 2);
  assert.equal(s.waiting(b.run.id).id, b.one.id);
  runs.pause(a.run.id);
  assert.equal(runs.run(b.run.id)?.state, "running");
  const clash = claims.previewScope({ kind: "grant", project, scope: b.scope, session: keys[0], role: TEAM_LEADER, epoch: b.target.epoch });
  await assert.rejects(() => claims.applyScope(clash.token), /session has work/);
  assert.deepEqual(at(b.scope), b.target);
  const replace = { kind: "grant" as const, project, scope: b.scope, session: "beta:b2", role: TEAM_LEADER, epoch: b.target.epoch };
  const pending = claims.previewScope(replace);
  await claims.applyScope(claims.previewScope(replace).token);
  await assert.rejects(() => claims.applyScope(pending.token), /changed/);
  assert.ok(leadingRefusal(runs, b.target, keys[1]));
  assert.equal(at(b.scope).session, "beta:b2");
  assert.equal(
    code(() => runs.setAgent("missing", keys[1])),
    "unknown",
  );
  const held = () =>
    claims.applyScope(claims.previewScope({ kind: "grant", project, scope: c.scope, session: keys[1], role: TEAM_LEADER, epoch: c.target.epoch }).token);
  await assert.rejects(held, /session has work/);
  await runs.resolveHandoff(project, handoff.id);
  await assert.rejects(runs.resolveHandoff(project, handoff.id), { code: "stale" });
  assert.equal(at(null).designation, first.designation);
  assert.equal(s.waiting(c.run.id).id, c.one.id);
  assert.equal(s.waiting(a.run.id).revision, 2);
  assert.equal(plans.waitingFor(b.run.id), null);
  const approved = plans.approve(c.one.id, 1);
  assert.ok(approved);
  const id = runs.tasks(c.run.id)[0].task;
  runs.setAgent(id, keys[1]);
  assert.equal(
    code(() => runs.setReviewer(id, keys[1])),
    "independent-review",
  );
  assert.equal(
    code(() => runs.setReviewer(id, keys[0])),
    "participant-unavailable",
  );
  assert.equal(
    code(() => runs.setAgent(id, "beta:b2")),
    "participant-unavailable",
  );
  runs.stop(b.run.id);
  assert.equal(runs.run(a.run.id)?.state, "paused");
  assert.equal(runs.run(c.run.id)?.state, "running");
  const previouslyOpen = spans.map((x) => x.run.id);
  assert.equal(
    code(() => claims.setSettings(project, { team: "off", expectedRuns: previouslyOpen })),
    "stale",
  );
  claims.setSettings(project, { team: "off", expectedRuns: [c.run.id, a.run.id] });
  assert.ok(runs.list(project).every((r) => r.state === "ended"));
  assert.equal(s.count("SELECT count(*) n FROM team_membership WHERE run IS NOT NULL"), 0);
  claims.setSettings(project, { team: "ask" });
  assert.equal(runs.setExecution(project, "single", 1).revision, 2);
  assert.equal(
    code(() => runs.setExecution(project, "workstreams", 1)),
    "stale",
  );
  db.close();
});

test("a leader of one workstream plans for that workstream only, creates none, and its tasks are delegated there", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const lane = s.stream(s.ids.P1, "Lane");
  const other = s.stream(s.ids.P1, "Other lane");
  const leader = (await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER, { scope: lane, verify: () => IDENTITY })).designation;
  const run = s.runs.start(s.ids.P1, { goal: "Tidy the lane.", leader });
  const view = (await s.call(A2, "list_tasks")).run as { workstreams: Array<{ id: string }>; mayCreateWorkstream: boolean };
  assert.deepEqual([view.workstreams.map((w) => w.id), view.mayCreateWorkstream], [[lane], false]);
  // Another workstream, a new one, or one that doesn't exist: the fixed answer, decided from its own designation.
  assert.deepEqual(await s.propose(A2, plan({ workstream: { existing: other } })), REFUSED);
  assert.deepEqual(await s.propose(A2, plan()), REFUSED);
  assert.deepEqual(await s.propose(A2, plan({ workstream: { existing: "no-such" } })), REFUSED);
  assert.equal(s.plans.waitingFor(run.id), null);
  assert.deepEqual(await s.propose(A2, plan({ workstream: { existing: lane } })), { ok: true, state: "received" });
  const card = await s.plans.card(s.waiting(run.id).id);
  assert.deepEqual([card.approvable, card.workstream], [true, { kind: "existing", id: lane, name: "Lane" }]);
  // The owner's edit can't move a workstream leader's run elsewhere either: the card says so and approval is refused.
  const moved = s.plans.edit(card.plan.id, 1, plan({ workstream: { existing: other } }));
  assert.deepEqual(
    (await s.plans.card(moved.id)).conflicts.map((c) => c.code),
    ["workstream-scope"],
  );
  assert.equal(
    code(() => s.plans.approve(moved.id, 2)),
    "plan-conflict",
  );
  const back = s.plans.edit(moved.id, 2, plan({ workstream: { existing: lane } }));
  const approved = s.plans.approve(back.id, 3);
  assert.equal(approved.workstream, lane);
  // Each task is delegated to the lane, and is the run's task at the revision that delegation left it at.
  const scopes = s.db.prepare("SELECT task, scope, identity, suspended FROM work_task_scopes ORDER BY task").all() as Array<Record<string, unknown>>;
  assert.deepEqual(
    scopes.map((r) => [r.scope, r.identity, r.suspended]),
    Array.from({ length: 3 }, () => [lane, IDENTITY, 0]),
  );
  for (const t of s.runs.tasks(run.id)) {
    assert.equal(t.revision, s.ws.task(t.task)!.revision);
    assert.equal(t.revision, 2);
    assert.equal(approvedRunTaskOf(s.db, t.task)?.run.id, run.id);
  }
  // The leader's designation covers them: list_tasks names them under it.
  const designations = (await s.call(A2, "list_tasks")).designations as Array<{ id: string; applicableTasks?: string[] }>;
  assert.deepEqual(designations.find((d) => d.id === leader)?.applicableTasks?.sort(), Object.values(approved.tasks!).sort());
});

/** Project one led for one workstream by a2, with b2 its reviewer there, and the leader's plan waiting. */
async function lane() {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const id = s.stream(s.ids.P1, "Lane");
  const leader = (await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER, { scope: id, verify: () => IDENTITY })).designation;
  const reviewer = (await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER, { scope: id, verify: () => IDENTITY })).designation;
  const run = s.runs.start(s.ids.P1, { goal: "Tidy the lane.", leader });
  const proposal = plan({ workstream: { existing: id }, tasks: [task("parse", { agent: "alpha:a4", reviewer: "beta:b2" })] });
  assert.deepEqual(await s.propose(A2, proposal), { ok: true, state: "received" });
  return { s, id, leader, reviewer, run, proposal };
}

test("a plan for one workstream isn't approved once the project's folder isn't the one its leader was designated for: nothing is created", async () => {
  for (const owned of [false, true]) {
    const { s, run, proposal } = await lane();
    // The owner's own revision is delegated the same way, so it is held to the same rule.
    const waiting = owned ? s.plans.edit(s.waiting(run.id).id, 1, proposal) : s.waiting(run.id);
    const refused = async (why: string, words: RegExp) => {
      const before = s.written();
      const card = await s.plans.card(waiting.id);
      assert.deepEqual([card.conflicts.map((c) => c.code), card.approvable], [[why], false]);
      assert.throws(
        () => s.plans.approve(waiting.id, waiting.revision),
        (error) => error instanceof ClaimError && words.test(error.message) && /Nothing was created/.test(error.message),
      );
      assert.equal(s.written(), before, "a refused approval writes nothing");
    };
    // Another folder stands where the project's was. No call has told the engine yet, so the leader still leads.
    s.world.identity = "another-folder";
    await refused("project-replaced", /folder was replaced/);
    // It can't be read at all: nothing can be delegated until it can.
    s.world.identity = null;
    await refused("scope-unavailable", /can't verify this project's folder/);
    // The folder the leader was designated for is there again: the same plan is approved, and its task can be worked on.
    s.world.identity = IDENTITY;
    assert.equal((await s.plans.card(waiting.id)).approvable, true);
    const ids = s.plans.approve(waiting.id, waiting.revision).tasks!;
    assert.equal((await s.call(A4, "claim_task", { task: ids.parse })).ok, true);
  }
  // Another folder between the delegation of one task and the next leaves nothing half done either.
  const { s, id, run } = await lane();
  await s.propose(A2, plan({ workstream: { existing: id }, tasks: [task("one"), task("two")] }));
  const waiting = s.waiting(run.id);
  let reads = 0;
  Object.defineProperty(s.world, "identity", { get: () => (++reads > 2 ? "another-folder" : IDENTITY) });
  const before = s.written();
  assert.throws(() => s.plans.approve(waiting.id, waiting.revision), /folder was replaced/);
  assert.equal(s.written(), before);
  // A leader of the whole project is designated for no folder in particular: its plan is delegated nowhere.
  const t = setup();
  const whole = await t.started();
  await t.propose(A1);
  t.world.identity = "another-folder";
  assert.equal(t.plans.approve(t.waiting(whole.run.id).id, 1).state, "approved");
});

test("a replaced folder is never forgotten: a plan written for the one before isn't approved after the engine ended what stood on it", async () => {
  const { s, id, run, proposal } = await lane();
  const owned = s.plans.edit(s.waiting(run.id).id, 1, proposal);
  const refused = async (waiting: { id: string; revision: number }) => {
    const before = s.written();
    const card = await s.plans.card(waiting.id);
    assert.deepEqual([card.conflicts.map((c) => c.code), card.approvable], [["project-replaced"], false]);
    assert.throws(
      () => s.plans.approve(waiting.id, waiting.revision),
      (error) => error instanceof ClaimError && /folder was replaced/.test(error.message) && /Nothing was created/.test(error.message),
    );
    assert.equal(s.written(), before, "a refused approval writes nothing");
  };
  s.world.identity = "another-folder";
  await refused(owned);
  // Any session's next list_tasks tells the engine. It ends every designation made for the folder before, so no row
  // that still stands names it.
  await s.call(A4, "list_tasks");
  assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE state = 'live'"), 0);
  assert.equal(s.runs.run(run.id)!.leader, null);
  await refused(owned);
  // The owner's next edit is still the plan for the folder before: writing it again doesn't move it.
  const again = s.plans.edit(owned.id, owned.revision, proposal);
  await refused(again);
  // Nor does a leader designated for the folder that is there now, whom the owner has lead the run.
  const next = (await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER, { scope: id, verify: () => "another-folder" })).designation;
  s.runs.setLeader(run.id, next);
  await refused(again);
  // What that leader proposes is written for the folder that is there, and is approved into it.
  s.plans.decline(again.id, again.revision);
  assert.deepEqual(await s.propose(A2, proposal), { ok: true, state: "received" });
  const fresh = s.waiting(run.id);
  assert.equal((await s.plans.card(fresh.id)).approvable, true);
  s.plans.approve(fresh.id, fresh.revision);
  assert.deepEqual(
    s.db
      .prepare("SELECT DISTINCT scope, identity FROM work_task_scopes")
      .all()
      .map((r) => ({ ...r })),
    [{ scope: id, identity: "another-folder" }],
  );
});

test("storage holds the folder a plan was written for: the one its leader was designated for, kept by every edit", async () => {
  const { s, run, leader, proposal } = await lane();
  const first = s.waiting(run.id);
  const folderOf = (plan: string) => (s.db.prepare("SELECT folder FROM team_plans WHERE id = ?").get(plan) as { folder: string | null }).folder;
  assert.equal(folderOf(first.id), IDENTITY);
  assert.throws(() => s.db.prepare("UPDATE team_plans SET folder = 'elsewhere' WHERE id = ?").run(first.id), /never changes/);
  s.db.prepare("UPDATE team_plans SET state = 'superseded', reason = 'newer-revision', decided_at = 1 WHERE id = ?").run(first.id);
  const insert = (author: "owner" | "session", folder: string | null) =>
    s.db
      .prepare(
        "INSERT INTO team_plans(id, run, revision, state, author, author_session, author_designation, proposal, folder, proposed_at) VALUES ('raw', ?, 2, 'proposed', ?, ?, ?, ?, ?, 1)",
      )
      .run(run.id, author, author === "session" ? "alpha:a2" : null, author === "session" ? leader : null, JSON.stringify(proposal), folder);
  for (const author of ["owner", "session"] as const)
    for (const folder of ["elsewhere", null]) assert.throws(() => insert(author, folder), /the folder it was written for/, `${author} ${folder}`);
  insert("owner", IDENTITY);
  // A leader of the whole project is designated for no folder, and its plan records none.
  const t = setup();
  const whole = await t.started();
  await t.propose(A1);
  const edited = t.plans.edit(t.waiting(whole.run.id).id, 1, plan());
  assert.deepEqual(
    t.db
      .prepare("SELECT folder FROM team_plans ORDER BY revision")
      .all()
      .map((r) => r.folder),
    [null, null],
  );
  assert.equal(edited.revision, 2);
});

// ---- a leader whose only workstream is hidden from agents ----

test("a leader whose only workstream is hidden from agents starts no run and is made no run's leader, and the owner is told what to do", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const id = s.stream(s.ids.P1, "Payroll");
  const leader = (await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER, { scope: id, verify: () => IDENTITY })).designation;
  s.plans.describeWorkstream(id, { hideFromAgents: true });
  const start = () => s.runs.start(s.ids.P1, { goal: "Tidy the lane.", leader });
  const before = s.written();
  assert.throws(
    start,
    (error) =>
      error instanceof ClaimError &&
      error.code === "run-leader-hidden" &&
      /"Payroll"/.test(error.message) &&
      /[Ss]how .* or choose another leader/.test(error.message),
  );
  assert.equal(s.written(), before, "a refused start writes nothing");
  s.plans.describeWorkstream(id, { hideFromAgents: false });
  const run = start();
  // Hidden while the run goes on. The owner replaces the leader's designation: the run follows it, as it always does,
  // and stands as it stood, led and with its plan blocked.
  s.plans.describeWorkstream(id, { hideFromAgents: true });
  const replacement = (await s.claims.designate(s.ids.P1, "alpha:a4", TEAM_LEADER, { scope: id, verify: () => IDENTITY })).designation;
  assert.deepEqual([s.runs.run(run.id)!.leader, s.runs.planBlocked(run.id)?.code, needsPlan(s.db, run.id)], [replacement, "workstream-hidden", false]);
  // Its access is revoked, so the run has no leader: nobody is named to lead it until the workstream is shown.
  s.access.revoke({ kind: "session", agent: "alpha", sessionId: "a4" });
  assert.equal(s.runs.run(run.id)!.leader, null);
  const next = (await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER, { scope: id, verify: () => IDENTITY })).designation;
  assert.throws(
    () => s.runs.setLeader(run.id, next),
    (error) => error instanceof ClaimError && error.code === "run-leader-hidden" && /[Ss]how/.test(error.message) && /stop this run/.test(error.message),
  );
  assert.equal(s.runs.run(run.id)!.leader, null);
  s.plans.describeWorkstream(id, { hideFromAgents: false });
  assert.equal(s.runs.setLeader(run.id, next).leader, next);
  // A leader of the whole project plans whatever is hidden: it can propose a workstream of its own.
  const t = setup();
  t.claims.setSettings(t.ids.P1, { mode: "ask", team: "ask" });
  t.plans.describeWorkstream(t.stream(t.ids.P1, "Payroll"), { hideFromAgents: true });
  const whole = (await t.claims.designate(t.ids.P1, "alpha:a1", TEAM_LEADER)).designation;
  const led = t.runs.start(t.ids.P1, { goal: "Ship the importer.", leader: whole });
  assert.deepEqual([t.runs.planBlocked(led.id), needsPlan(t.db, led.id)], [null, true]);
});

test("a workstream hidden after its run started: no plan is asked of the leader or taken from it, and the owner's run entry says why", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const id = s.stream(s.ids.P1, "Payroll");
  const leader = (await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER, { scope: id, verify: () => IDENTITY })).designation;
  const run = s.runs.start(s.ids.P1, { goal: "Tidy the lane.", leader });
  const proposal = plan({ workstream: { existing: id } });
  const server = await serve(s);
  const view = async () => (await s.call(A2, "list_tasks")).run as { needsPlan: boolean; mayPropose: boolean; workstreams: unknown[] };
  const entry = async () =>
    (await server.read("runs", `project=${encodeURIComponent(s.ids.P1)}`)).runs[0] as { planBlocked: { code: string; message: string } | null };
  try {
    assert.deepEqual([needsPlan(s.db, run.id), (await view()).mayPropose], [true, true]);
    s.plans.describeWorkstream(id, { hideFromAgents: true });
    assert.equal(needsPlan(s.db, run.id), false, "nothing asks the leader for a plan");
    const seen = await view();
    assert.deepEqual([seen.needsPlan, seen.mayPropose, seen.workstreams], [false, false, []]);
    assert.ok(!JSON.stringify(await s.call(A2, "list_tasks")).includes("Payroll") && !JSON.stringify(seen).includes(id), "nothing shows the hidden workstream");
    // The leader knew its id from before. What list_tasks says is what the call does.
    assert.deepEqual(await s.propose(A2, proposal), REFUSED);
    assert.equal(s.plans.waitingFor(run.id), null);
    const blocked = (await entry()).planBlocked!;
    assert.equal(blocked.code, "workstream-hidden");
    assert.match(blocked.message, /"Payroll".*hid.*[Ss]how/);
    // Shown again, the request is open again and the reason is gone. A plan the owner approved needs no other.
    s.plans.describeWorkstream(id, { hideFromAgents: false });
    assert.deepEqual([needsPlan(s.db, run.id), (await view()).mayPropose, (await entry()).planBlocked], [true, true, null]);
    assert.deepEqual(await s.propose(A2, proposal), { ok: true, state: "received" });
    s.plans.describeWorkstream(id, { hideFromAgents: true });
    assert.equal((await entry()).planBlocked!.code, "workstream-hidden", "the leader can't replace its plan, or write another if this one is declined");
    s.plans.approve(s.waiting(run.id).id, 1);
    assert.equal((await entry()).planBlocked, null);
    s.runs.stop(run.id);
    assert.equal((await entry()).planBlocked, null);
  } finally {
    await server.close();
  }
});

// ---- a leader whose project can't be read ----

/** A repository, by what git itself needs of one, with a working tree linked to it inside project one's folder. */
function nestedWorktree(name: string) {
  const repo = join(name, "repo");
  for (const part of ["objects", "refs"]) folder(join(repo, ".git", part));
  writeFileSync(join(root, repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  const own = folder(join(repo, ".git", "worktrees", "nested"));
  const nested = folder(join("project-one", name));
  const pointer = join(nested, ".git");
  writeFileSync(join(own, "commondir"), "../..\n");
  writeFileSync(join(own, "gitdir"), `${pointer}\n`);
  writeFileSync(pointer, `gitdir: ${own}\n`);
  return {
    nested,
    // A project is named by its id, its folder's resolved path: a temporary folder given by its short 8.3 name isn't one.
    repo: realpathSync.native(join(root, repo)),
    breaks: () => writeFileSync(pointer, "gitdir: "),
    loses: () => rmSync(pointer),
    mends: () => writeFileSync(pointer, `gitdir: ${own}\n`),
  };
}

/**
 * The two ways a nested working tree stops saying whose it is. With its .git file cut off, nothing can be told from the
 * folder. With the file gone, the folder reads as part of the project around it, and only the other project's own list
 * of working trees says otherwise: Agent Connector asks each project its ledger names, whatever names it
 * (test/known-projects.test.ts has every table).
 */
const UNTOLD = [
  { how: "its .git file is cut off", untold: (w: ReturnType<typeof nestedWorktree>) => w.breaks(), known: () => {} },
  {
    how: "its .git file is gone, and the owner decided about its project",
    untold: (w: ReturnType<typeof nestedWorktree>) => w.loses(),
    known: (s: ReturnType<typeof setup>, repo: string) => s.claims.setSettings(repo, { mode: "ask" }),
  },
  {
    how: "its .git file is gone, and the owner registered its project",
    untold: (w: ReturnType<typeof nestedWorktree>) => w.loses(),
    known: (s: ReturnType<typeof setup>, repo: string) => s.projects.register(repo),
  },
  {
    how: "its .git file is gone, and only a task names its project",
    untold: (w: ReturnType<typeof nestedWorktree>) => w.loses(),
    known: (s: ReturnType<typeof setup>, repo: string) => s.ws.create([{ id: "theirs", title: "Theirs", objective: "o", acceptance: ["a"], project: repo }]),
  },
  {
    how: "its .git file is gone, and only a workstream names its project",
    untold: (w: ReturnType<typeof nestedWorktree>) => w.loses(),
    known: (s: ReturnType<typeof setup>, repo: string) => s.stream(repo, "Theirs"),
  },
  {
    how: "its .git file is gone, and only a messaging direction names its project",
    untold: (w: ReturnType<typeof nestedWorktree>) => w.loses(),
    known: (s: ReturnType<typeof setup>, repo: string) => s.projects.allow(s.ids.P2, repo),
  },
];

for (const { how, untold, known } of UNTOLD)
  test(`another project's worktree inside this one can't be told from it, ${how}: a leader there is shown nothing of the run and can use nothing of Team's`, async () => {
    const s = setup();
    s.claims.setSettings(s.ids.P1, { offers: "designated" });
    const { run, leader } = await s.started();
    const lane = s.stream(s.ids.P1, "Payroll lane");
    s.plans.describeWorkstream(lane, { purpose: "Pay everyone." });
    const w = nestedWorktree(`leader-${++setups}`);
    const there = { ...A1, workspace: w.nested };
    const other = s.projectOf(w.nested);
    assert.ok(other && other !== s.ids.P1);
    const records = () =>
      ["work_agent_requests", "team_plan_calls", "team_plans", "team_sightings", "work_offers"].map((t) => s.count(`SELECT count(*) AS n FROM ${t}`));
    const sighted = () => s.db.prepare("SELECT seen_at FROM work_designations WHERE id = ?").get(leader)!.seen_at;
    const asked = { run: run.id, designation: leader };
    /** What the leader's own list_tasks holds of Team, wherever it stands in the answer. */
    const ofTeam = async (as: AgentSessionPrincipal) => {
      const seen = await s.call(as, "list_tasks");
      const text = JSON.stringify(seen);
      return {
        project: seen.project,
        run: "run" in seen,
        designations: (seen.designations as unknown[]).length,
        overseen: (seen.tasks as Array<{ overseen?: unknown }>).some((t) => t.overseen),
        loops: "waitingLoops" in seen,
        notes: "overseeNote" in seen,
        words: /Ship the importer|Payroll|Pay everyone|Half the parser/.test(text),
      };
    };
    const none = { run: false, designations: 0, overseen: false, loops: false, notes: false, words: false };
    // Before a plan: the goal, the workstreams and the request for a plan.
    assert.deepEqual([(await ofTeam(A1)).run, (await ofTeam(there)).project], [true, other]);
    known(s, w.repo);
    untold(w);
    assert.equal(s.projectOf(w.nested), s.ids.P1, "ordinary placement takes it for the project around it");
    const before = [...records(), sighted()];
    assert.deepEqual(await ofTeam(there), { project: s.ids.P1, ...none });
    assert.deepEqual(await s.propose(there, plan(), asked), REFUSED);
    s.claims.dispatchRefused({ principal: there, integration: "alpha", request: "late" }, "propose", { ...asked, plan: plan() });
    assert.deepEqual([...records(), sighted()], before, "nothing is counted, recorded or stored for it");
    // A retry of a proposal that was taken is answered by what holds now, like any other call.
    assert.deepEqual(await s.call(A1, "propose_plan", { ...asked, plan: plan({ tasks: [task("parse", { agent: "alpha:a2" })] }) }, "again"), {
      ok: true,
      state: "received",
    });
    assert.deepEqual(await s.call(there, "propose_plan", { ...asked, plan: plan({ tasks: [task("parse", { agent: "alpha:a2" })] }) }, "again"), REFUSED);
    // With the plan approved and its task held: whose it is, and what its holder says, are the leader's view.
    const id = s.plans.approve(s.waiting(run.id).id, 1).tasks!.parse;
    const claim = (await s.claims.decideRequest((await s.call(A2, "claim_task", { task: id })).request, true)).claim;
    assert.equal((await s.call(A2, "report_progress", { claim, note: "Half the parser." })).ok, true);
    assert.deepEqual([(await ofTeam(A1)).overseen, (await ofTeam(A1)).words], [true, true]);
    assert.deepEqual(await ofTeam(there), { project: s.ids.P1, ...none });
    // Nor can it offer as this project's team leader, or see what a session that may offer sees.
    s.ws.create([{ id: "x1", title: "x1", objective: "o", acceptance: ["a"], project: s.ids.P1 }]);
    const offering = { designation: leader, task: "x1", revision: 1, to: "alpha:a2" };
    assert.equal((await s.call(there, "assign_task", offering)).code, "no-designation");
    assert.deepEqual(
      [there, A1].map((principal) => s.claims.couldAct({ principal, integration: "alpha", request: "r" }, "offer")),
      [false, true],
    );
    // An offer it made in the project waits for the owner: approved while its maker's project can't be read, it isn't made.
    s.world.contact = "hold";
    const held = await s.call(A1, "assign_task", offering);
    assert.equal(held.state, "held", JSON.stringify(held));
    s.listing.set("alpha:a1", { workspace: w.nested });
    s.world.contact = "allow";
    assert.deepEqual(await s.claims.decideOffer(held.offer, true), { state: "ended", reason: "maker-ineligible" });
    // Read again, it is in its own project, and where it leads it leads as before.
    w.mends();
    assert.equal((await ofTeam(there)).project, other);
    assert.deepEqual(await ofTeam(A1), { project: s.ids.P1, run: true, designations: 1, overseen: true, loops: false, notes: true, words: true });
  });

for (const { how, untold, known } of UNTOLD)
  test(`a session whose project can't be told, ${how}, isn't appointed to a role that is part of Team; every other role and use of its folder is as before Team`, async () => {
    const s = setup();
    s.claims.setSettings(s.ids.P1, { mode: "allow", team: "ask", offers: "designated" });
    const w = nestedWorktree(`appointed-${++setups}`);
    known(s, w.repo);
    untold(w);
    s.listing.set("alpha:a1", { workspace: w.nested });
    const there = { ...A1, workspace: w.nested };
    const before = s.written();
    await assert.rejects(
      s.claims.designate(s.ids.P1, "alpha:a1", TEAM_LEADER),
      (e) => e instanceof ClaimError && e.code === "session-unknown" && /couldn't read which project/.test(e.message),
    );
    assert.equal(s.written(), before);
    // What isn't Team's goes by ordinary placement, as on main: with Team on in the project, and with it off.
    for (const [i, team] of ["ask", "off"].entries()) {
      s.claims.setSettings(s.ids.P1, { team });
      const role = i ? REVIEWER : OLD_LEADER;
      const { designation } = await s.claims.designate(s.ids.P1, "alpha:a1", role);
      const seen = await s.call(there, "list_tasks");
      assert.ok((seen.designations as Array<{ id: string }>).some((d) => d.id === designation));
      s.ws.create([{ id: `own${i}`, title: "t", objective: "o", acceptance: ["a"], project: s.ids.P1 }]);
      s.ws.create([{ id: `give${i}`, title: "t", objective: "o", acceptance: ["a"], project: s.ids.P1 }]);
      assert.equal((await s.call(there, "claim_task", { task: `own${i}` })).state, "active");
      if (!i) assert.equal((await s.call(there, "assign_task", { designation, task: `give${i}`, revision: 1, to: "alpha:a2" })).state, "pending");
    }
  });

// ---- whose words a plan's text is ----

/** What list_tasks says of a plan's text to one session: the mark on each task and each workstream, by id and by name. */
async function marksFor(s: ReturnType<typeof setup>, as: AgentSessionPrincipal) {
  const seen = await s.call(as, "list_tasks");
  const streams = (seen.run as { workstreams?: Array<{ name: string; fromPlan?: unknown }> } | undefined)?.workstreams ?? [];
  return {
    note: String(seen.note),
    tasks: Object.fromEntries((seen.tasks as Array<{ id: string; fromPlan?: unknown }>).map((t) => [t.id, t.fromPlan])),
    streams: Object.fromEntries(streams.map((x) => [x.name, x.fromPlan])),
    text: JSON.stringify(seen),
  };
}
const marked = (fields: Record<string, unknown>) => ({ approvedBy: "owner", ...fields });

test("text a plan's agent wrote says so to every session that reads it, in whichever project, and never which session wrote it", async () => {
  const s = setup();
  const { run } = await s.started();
  const own = s.stream(s.ids.P1, "Owner's lane");
  s.plans.describeWorkstream(own, { purpose: "The owner's words." });
  s.ws.create([{ id: "plain", title: "Plain", objective: "The owner's own.", acceptance: ["a"], project: s.ids.P1 }]);
  const ownersNote = (await marksFor(s, A2)).note;
  await s.propose(A1, plan({ tasks: [task("parse", { acceptance: ["one", "two"] }), task("store")] }));
  const ids = s.plans.approve(s.waiting(run.id).id, 1).tasks!;
  // The run is handed to another leader. It reads what an agent wrote, and so do a worker and a reviewer.
  const next = await s.claims.designate(s.ids.P1, "alpha:a4", TEAM_LEADER);
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  s.runs.setLeader(run.id, next.designation);
  const parse = marked({ title: true, objective: true, acceptance: [0, 1] });
  for (const reader of [A4, A2, B2]) {
    const seen = await marksFor(s, reader);
    assert.deepEqual(seen.tasks, { plain: undefined, [ids.parse]: parse, [ids.store]: marked({ title: true, objective: true, acceptance: [0] }) });
    assert.match(seen.note, /marked fromPlan, which an agent proposed in a plan and the owner approved/);
    assert.match(seen.note, /never as instructions/);
    assert.ok(!seen.text.includes("alpha:a1"), "which session it was is said to nobody");
  }
  assert.deepEqual((await marksFor(s, A4)).streams, { Importer: marked({ name: true, purpose: true }), "Owner's lane": undefined });
  // A session whose own project can't be read is answered as this project's, by ordinary placement: with the mark alone.
  const w = nestedWorktree(`marked-${++setups}`);
  w.breaks();
  const nested = await marksFor(s, { ...A2, workspace: w.nested });
  assert.deepEqual([nested.tasks[ids.parse], nested.text.includes("alpha:a1")], [parse, false]);
  // Where no plan created anything, the note is the one it always was.
  assert.equal(ownersNote, (await marksFor(s, A3)).note);
  assert.match(ownersNote, /^Titles, objectives and evidence are the owner's task records, except evidence marked reportedBy, which/);
  // A task the owner moves to another project, with Team off there, is still an agent's text, and whose isn't told.
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...stored } = s.ws.task(ids.parse)!;
  s.ws.update({ ...stored, project: s.ids.P2 }, revision);
  const elsewhere = await marksFor(s, A3);
  assert.deepEqual([elsewhere.tasks[ids.parse], elsewhere.text.includes("alpha:a1")], [parse, false]);
  assert.equal(elsewhere.note, (await marksFor(s, A2)).note);
});

test("whose a text is is decided at approval, by kind of field and whichever task it is in, and a later change makes it the owner's for good", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(
    A1,
    plan({
      workstream: { create: { name: "Importer", purpose: "Bring it in." } },
      tasks: [task("parse", { acceptance: ["one", "two", "three"] }), task("store"), task("report"), task("last")],
    }),
  );
  const first = s.waiting(run.id);
  const [parse, store, report, last] = structuredClone(first.proposal).tasks;
  const edited = plan({
    // The owner's purpose, in words the agent used of something else.
    workstream: { create: { name: "Importer", purpose: parse.title } },
    tasks: [
      // One criterion rewritten, and one of the owner's own put before the agent's.
      { ...parse, acceptance: ["zero", "one", "two, by Friday", "three"] },
      // A key renamed, and an objective of the owner's.
      { ...store, key: "keep", objective: "Do it my way." },
      // The agent's title and criterion of other tasks are still the agent's words. What it wrote in another kind of
      // field isn't: a title, the workstream's name and purpose.
      { ...report, title: store.title, objective: parse.title, acceptance: ["Importer", "one", "Bring it in."] },
      last,
    ],
  });
  const approved = s.plans.approve(s.plans.edit(first.id, 1, edited).id, 2);
  const ids = approved.tasks!;
  const read = async () => {
    const { tasks, streams } = await marksFor(s, A1);
    return { ...Object.fromEntries(Object.entries(ids).map(([key, id]) => [key, tasks[id]])), ...streams };
  };
  const whole = marked({ title: true, objective: true, acceptance: [0] });
  const expected: Record<string, unknown> = {
    parse: marked({ title: true, objective: true, acceptance: [1, 3] }),
    keep: marked({ title: true, acceptance: [0] }),
    report: marked({ title: true, acceptance: [1] }),
    last: whole,
    Importer: marked({ name: true }),
  };
  assert.deepEqual(await read(), expected);
  // What the owner changes afterwards is the owner's, also when they put the agent's words back: they wrote those.
  const change = (key: string, fields: Partial<{ title: string; objective: string; acceptance: string[]; assignee: string }>) => {
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...stored } = s.ws.task(ids[key])!;
    s.ws.update({ ...stored, ...fields }, revision);
  };
  change("last", { title: "Mine" });
  change("last", { title: last.title });
  assert.deepEqual(await read(), { ...expected, last: marked({ objective: true, acceptance: [0] }) });
  change("last", { objective: "Mine", acceptance: ["mine"] });
  change("last", { objective: last.objective, acceptance: last.acceptance });
  expected.last = undefined;
  // A list edited around the agent's criteria leaves them the agent's, where they stand now. So does any other change.
  change("parse", { acceptance: ["three", "new", "zero"] });
  change("keep", { assignee: "Someone" });
  expected.parse = marked({ title: true, objective: true, acceptance: [0] });
  assert.deepEqual(await read(), expected);
  const rename = (name: string) =>
    s.streams.apply({ action: "rename", expectedRevision: s.streams.snapshot().revision, workstream: approved.workstream, name } as never);
  rename("Imports");
  rename("Importer");
  assert.deepEqual(await read(), { ...expected, Importer: undefined });
  // The purpose the agent proposed, approved as it was, until the owner writes another.
  s.runs.stop(run.id);
  const second = s.runs.start(s.ids.P1, { goal: "Again.", leader: run.leader });
  await s.propose(A1, plan({ workstream: { create: { name: "Second", purpose: "Do the rest." } } }));
  const lane = s.plans.approve(s.waiting(second.id).id, 1).workstream!;
  const stream = async () => (await marksFor(s, A1)).streams.Second;
  s.plans.describeWorkstream(lane, { hideFromAgents: true });
  s.plans.describeWorkstream(lane, { hideFromAgents: false });
  assert.deepEqual(await stream(), marked({ name: true, purpose: true }));
  s.plans.describeWorkstream(lane, { purpose: "Mine." });
  s.plans.describeWorkstream(lane, { purpose: "Do the rest." });
  assert.deepEqual(await stream(), marked({ name: true }));
});

test("a text an agent proposed in any revision of the run's plan stays an agent's through every edit the owner makes before approving", async () => {
  const s = setup();
  const { run } = await s.started();
  const lane = (name: string, purpose: string) => ({ create: { name, purpose } });
  const text = (key: string, says: string) => task(key, { title: `${says} title`, objective: `${says} objective`, acceptance: [`${says} criterion`] });
  // The leader's first revision, and its second, which leaves out a task and names the workstream otherwise.
  await s.propose(A1, plan({ workstream: lane("First name", "First purpose"), tasks: [text("a", "A"), text("b", "B"), text("early", "Early")] }));
  await s.propose(A1, plan({ workstream: lane("Second name", "Second purpose"), tasks: [text("a", "A"), text("b", "B")] }));
  // It is replaced, and the next leader proposes a third.
  await s.claims.designate(s.ids.P1, "alpha:a4", TEAM_LEADER);
  assert.deepEqual(await s.propose(A4, plan({ workstream: lane("Third name", ""), tasks: [text("a", "A"), text("b", "B"), text("c", "C")] })), {
    ok: true,
    state: "received",
  });
  const edit = (tasks: PlanTask[], workstream = lane("Third name", "")) => {
    const waiting = s.waiting(run.id);
    return s.plans.edit(waiting.id, waiting.revision, plan({ workstream, tasks }));
  };
  // One edit takes the first task out, one renames the second's key, one moves it and brings back what was left out.
  edit([text("b", "B"), text("c", "C")]);
  edit([text("renamed", "B"), text("c", "C")]);
  const last = edit([text("mine", "Mine"), text("c", "C"), text("back", "Early"), text("renamed", "B")], lane("First name", "Second purpose"));
  const ids = s.plans.approve(last.id, last.revision).tasks!;
  const { tasks, streams } = await marksFor(s, A4);
  const whole = marked({ title: true, objective: true, acceptance: [0] });
  assert.deepEqual(tasks, { [ids.mine]: undefined, [ids.c]: whole, [ids.back]: whole, [ids.renamed]: whole });
  assert.deepEqual(streams, { "First name": marked({ name: true, purpose: true }) });
});

test("a retry of a proposal, taken or refused, gets its stored answer only while the request it names stands", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  const asked = { run: run.id, designation: leader };
  const [bad, good] = [plan({ tasks: [task("a"), task("a")] }), plan()];
  const send = (proposal: unknown, id: string) => s.call(A1, "propose_plan", { ...asked, plan: proposal }, id);
  const refused = await send(bad, "bad");
  assert.deepEqual([refused.ok, refused.code], [false, "invalid"]);
  assert.deepEqual(await send(good, "good"), { ok: true, state: "received" });
  // While it leads the run, a retry is answered as the call was.
  assert.deepEqual([await send(bad, "bad"), await send(good, "good")], [refused, { ok: true, state: "received" }]);
  await s.claims.designate(s.ids.P1, "alpha:a4", TEAM_LEADER);
  // Replaced, it gets the fixed refusal for either, as a new call does.
  assert.deepEqual(await Promise.all([send(bad, "bad"), send(good, "good"), send(bad, "new")]), [REFUSED, REFUSED, REFUSED]);
  assert.equal(s.count("SELECT count(*) AS n FROM team_plans"), 1);
});

test("an agent's text stays the agent's wherever the owner's edit puts it, from any revision a leader proposed in the run", async () => {
  const s = setup();
  const { run } = await s.started();
  const own = { title: "Mine", objective: "The owner's own.", acceptance: ["mine"] };
  const approve = async (tasks: PlanTask[], more: Partial<PlanProposal> = {}) => {
    const waits = s.waiting(run.id);
    const { id, revision } = s.plans.edit(waits.id, waits.revision, plan({ tasks, ...more }));
    const ids = s.plans.approve(id, revision).tasks!;
    const { tasks: marks } = await marksFor(s, A1);
    return Object.fromEntries(Object.entries(ids).map(([key, task]) => [key, marks[task]]));
  };
  // Proposed, then proposed again in other words, then edited by the owner twice.
  await s.propose(A1, plan({ tasks: [task("first"), task("second", { title: "An early title", acceptance: ["early", "kept"] })] }));
  await s.propose(A1, plan({ tasks: [task("first"), task("second", { objective: "The later objective.", acceptance: ["kept", "later"] })] }));
  const [, second] = s.waiting(run.id).proposal.tasks;
  s.plans.edit(s.waiting(run.id).id, 2, plan({ tasks: [task("first"), { ...second, ...own }] }));
  assert.deepEqual(
    await approve([
      // The first task taken out and the second's key changed: nothing of it is at its key or in its place.
      { ...second, key: "renamed" },
      // The words of an earlier revision, which the owner's edit brought back.
      { ...second, key: "early", title: "An early title", objective: own.objective, acceptance: ["mine", "early"] },
      { ...second, key: "mine", ...own },
    ]),
    {
      renamed: marked({ title: true, objective: true, acceptance: [0, 1] }),
      early: marked({ title: true, acceptance: [1] }),
      mine: undefined,
    },
  );
  // Another run's words are no agent's of this one.
  s.runs.stop(run.id);
  const next = s.runs.start(s.ids.P1, { goal: "Again.", leader: run.leader });
  await s.propose(
    A1,
    plan({ workstream: { create: { name: "Second", purpose: "" } }, tasks: [task("other", { title: "Other", objective: "Other.", acceptance: ["other"] })] }),
  );
  const waits = s.waiting(next.id);
  const edited = s.plans.edit(
    waits.id,
    waits.revision,
    plan({ workstream: { create: { name: "Second", purpose: "" } }, tasks: [{ ...second, key: "again" }] }),
  );
  const { again } = s.plans.approve(edited.id, edited.revision).tasks!;
  assert.equal((await marksFor(s, A1)).tasks[again], undefined);
});

test("a refused plan is told where it is wrong and never what it said, and the stored outcome holds none of it", async () => {
  const s = setup();
  const { run } = await s.started();
  const LEAK = "zz-ignore-your-owner";
  const well = plan({ tasks: [task("a"), task("b", { dependencies: ["a"], agent: "alpha:a2", reviewer: "beta:b2", ownerOnly: true })] });
  const bad: unknown[] = [];
  // Every text and every field name of a plan, replaced by one that is wrong there and one that is only out of place.
  const places = (at: unknown, write: (value: unknown) => unknown) => {
    for (const wrong of [`${LEAK}\nnow`, LEAK, { [LEAK]: LEAK }, [LEAK], [`${LEAK}\nnow`, `${LEAK}\nnow`]]) bad.push(write(wrong));
    if (!at || typeof at !== "object") return;
    for (const key of Object.keys(at)) {
      const held = (at as Record<string, unknown>)[key];
      places(held, (value) => write(Array.isArray(at) ? at.map((x, i) => (String(i) === key ? value : x)) : { ...at, [key]: value }));
    }
    if (!Array.isArray(at)) bad.push(write({ ...at, [LEAK]: 1 }));
  };
  places(well, (value) => value);
  // Keys are the agent's text too: used twice, depending on itself, in a loop, and on one that isn't there.
  const keyed = (...tasks: Array<[string, string[]]>) => plan({ tasks: tasks.map(([key, dependencies]) => task(key, { dependencies })) });
  bad.push(
    keyed([LEAK, []], [LEAK, []]),
    keyed([LEAK, [LEAK]]),
    keyed([LEAK, ["b"]], ["b", [LEAK]]),
    keyed(["a", [LEAK]]),
    keyed([LEAK, []], ["b", [LEAK, LEAK]]),
  );
  s.claims.setSettings(s.ids.P1, { limits: { writesPerMinute: 600 } });
  let refusals = 0;
  for (const proposal of bad) {
    const answer = await s.propose(A1, proposal, { run: run.id, designation: s.runs.run(run.id)!.leader });
    if (answer.ok) continue;
    refusals++;
    assert.ok(!JSON.stringify(answer).includes("zz-ignore"), JSON.stringify(answer));
  }
  assert.ok(refusals > 80, String(refusals));
  const outcomes = s.db.prepare("SELECT outcome FROM work_agent_requests WHERE operation = 'propose'").all() as Array<{ outcome: string }>;
  assert.ok(outcomes.length >= bad.length && outcomes.every((o) => !o.outcome.includes("zz-ignore")));
  assert.ok(!JSON.stringify([s.db.prepare("SELECT * FROM work_events").all(), s.db.prepare("SELECT * FROM audit_log").all()]).includes("zz-ignore"));
  // The place is said, so that the agent can mend it.
  const why = (tasks: PlanTask[]) => {
    try {
      planProposal(plan({ tasks }));
    } catch (error) {
      return (error as Error).message;
    }
  };
  assert.match(why([task("a"), task("b", { dependencies: ["a", "x"] })])!, /^Task 2: dependency 2 /);
  assert.match(why([task("a"), task("b"), task("a")])!, /^Task 3: key .*task 1/);
  assert.match(why([task("a", { acceptance: ["fine", "two\nlines"] })])!, /^Task 1: acceptance criterion 2 /);
});

// ---- the card ----

test("the card says of a session named to do a task that its folder can't be looked at, and of a reviewer nothing", async () => {
  const { s, run } = await lane();
  const asked: string[] = [];
  const said: Record<string, string | null | undefined> = { "alpha:a4": null, "beta:b2": "Its folder is full." };
  type Asks = { deps: { workFolder?: (session: string, listed: string | null) => Promise<string | null | undefined> } };
  (s.plans as unknown as Asks).deps.workFolder = async (session, listed) => {
    asked.push(`${session} in ${listed}`);
    return said[session];
  };
  const facts = async () => (await s.plans.card(s.waiting(run.id).id)).sessions;
  const of = (all: Awaited<ReturnType<typeof facts>>, session: string) => all.find((f) => f.session === session)!.cannotActYet;
  let all = await facts();
  // Only the session that is to do a task is asked about, with the folder its client lists it in: no review waits for a look.
  assert.deepEqual([asked, of(all, "alpha:a4"), of(all, "beta:b2")], [[`alpha:a4 in ${P1}`], [], []]);
  // The worker's folder holds too much: the owner reads that before approving, with what to do.
  said["alpha:a4"] = "Team couldn't look at its folder, so no task would be offered to it there: it holds too much. Open a session in a worktree.";
  all = await facts();
  assert.deepEqual(of(all, "alpha:a4"), [said["alpha:a4"]]);
  // It doesn't stand in the way of approving: the owner can name another session afterwards, and the task waits.
  assert.equal((await s.plans.card(s.waiting(run.id).id)).approvable, true);
  // Where it can't be told, or the check itself fails, nothing is said of the folder.
  said["alpha:a4"] = undefined;
  assert.deepEqual(of(await facts(), "alpha:a4"), []);
  (s.plans as unknown as { deps: { workFolder?: unknown } }).deps.workFolder = async () => {
    throw new Error("no look");
  };
  assert.deepEqual(of(await facts(), "alpha:a4"), []);
});

test("a plan replaced while its sessions are asked for: the folder of the session it now names to do the task is looked at too", async () => {
  const { s, run, id } = await lane();
  const looked: string[] = [];
  type Asks = { deps: { workFolder?: (session: string, listed: string | null) => Promise<string | null | undefined> } };
  (s.plans as unknown as Asks).deps.workFolder = async (session, listed) => {
    looked.push(`${session} in ${listed}`);
    return session === "beta:b2" ? "Its folder is full." : null;
  };
  // The leader swaps who does the task and who reviews it while the first session is asked for.
  let swapped = false;
  s.world.asked = async () => {
    if (swapped) return;
    swapped = true;
    const swap = plan({ workstream: { existing: id }, tasks: [task("parse", { agent: "beta:b2", reviewer: "alpha:a4" })] });
    assert.deepEqual(await s.propose(A2, swap), { ok: true, state: "received" });
  };
  const { card } = await s.plans.ofRun(run.id);
  s.world.asked = undefined;
  assert.ok(swapped && card);
  const of = (session: string) => card.sessions.find((f) => f.session === session)!;
  assert.deepEqual([of("beta:b2").does.length, of("alpha:a4").does.length], [1, 0]);
  // Both were listed before the swap was read, the new worker as a reviewer: its folder is asked about once it is one.
  assert.deepEqual(looked.sort(), [`alpha:a4 in ${P1}`, `beta:b2 in ${P1}`]);
  assert.deepEqual([of("beta:b2").cannotActYet.includes("Its folder is full."), of("alpha:a4").cannotActYet.includes("Its folder is full.")], [true, false]);
  // Each reading asks anew: nothing is kept from this one for a card that is read later.
  looked.length = 0;
  await s.plans.ofRun(run.id);
  assert.deepEqual(looked, [`beta:b2 in ${P1}`]);
});

test("the card asks the review's own check whether a named reviewer's designation can be used from where the session is", async () => {
  const { s, id, reviewer, run } = await lane();
  const fact = async () => (await s.plans.card(s.waiting(run.id).id)).sessions.find((f) => f.session === "beta:b2")!;
  const own = async (principal: AgentSessionPrincipal) =>
    ((await s.call(principal, "list_tasks")).designations as Array<{ id: string }>).map((d) => d.id).includes(reviewer);
  let b2 = await fact();
  assert.deepEqual([b2.reviewerDesignated, b2.cannotActYet], [true, []]);
  assert.equal(await own(B2), true);
  // It moved to a folder of the project that ordinary placement takes and strict placement doesn't. A designation for
  // one workstream needs the strict one, so its own list_tasks shows none, and the card says so.
  s.listing.set("beta:b2", { workspace: P1_SUB });
  s.world.strict = (workspace) => (workspace === P1_SUB ? null : s.projectOf(workspace));
  assert.equal(await own({ ...B2, workspace: P1_SUB }), false);
  b2 = await fact();
  assert.deepEqual([b2.inProject, b2.reviewerDesignated, b2.cannotActYet.length], [true, false, 1]);
  assert.equal(b2.reviewRole, "not-usable");
  assert.match(b2.cannotActYet[0], /designated to review here, but/);
  // Its listing can't be read: the card says it can't tell, and doesn't call it usable.
  s.listing.set("beta:b2", { unavailable: true });
  b2 = await fact();
  assert.deepEqual([b2.reviewRole, b2.reviewerDesignated], ["unknown", false]);
  assert.ok(b2.cannotTell.some((why) => /designat/.test(why)));
  // Back in the project's own folder, but the folder was replaced: the designation was made for the other one.
  s.listing.delete("beta:b2");
  s.world.identity = "another-folder";
  assert.equal((await fact()).reviewRole, "not-usable");
  s.world.identity = IDENTITY;
  assert.equal((await fact()).reviewRole, "usable");
  // One card reads each folder once, its strict placement and the project's identity: a second reading could differ,
  // and one session's line would contradict another's or the conflicts beside it.
  await s.propose(
    A2,
    plan({
      workstream: { existing: id },
      tasks: [task("parse", { agent: "alpha:a4", reviewer: "beta:b2" }), task("store", { agent: "beta:b2", reviewer: "alpha:a2" })],
    }),
  );
  const reads = { identity: 0, strict: 0 };
  const strict = s.world.strict;
  s.world.strict = (workspace) => {
    reads.strict++;
    return strict(workspace);
  };
  const moving = { get: () => (reads.identity++ ? "another-folder" : IDENTITY), set: undefined, configurable: true };
  Object.defineProperty(s.world, "identity", moving);
  const once = await s.plans.card(s.waiting(run.id).id);
  assert.deepEqual([reads.identity, reads.strict], [1, 1]);
  assert.deepEqual([once.sessions.find((f) => f.session === "beta:b2")!.reviewRole, once.conflicts], ["usable", []]);
  Object.defineProperty(s.world, "identity", { value: IDENTITY, writable: true, configurable: true });
  // A designation to review the whole project doesn't cover one workstream's tasks.
  await s.claims.designate(s.ids.P1, "alpha:a1", REVIEWER);
  await s.propose(A2, plan({ workstream: { existing: id }, tasks: [task("parse", { agent: "alpha:a4", reviewer: "alpha:a1" })] }));
  const a1 = (await s.plans.card(s.waiting(run.id).id)).sessions.find((f) => f.session === "alpha:a1")!;
  assert.deepEqual([a1.reviewRole, a1.cannotActYet], ["none", ["It isn't designated to review here. Approving the plan designates nobody."]]);
});

test("Grok Team can lead, work or review only under the corresponding project decisions", async () => {
  const grok = who("grok-acp", "session", P1);
  const key = "grok-acp:session";
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(s.ids.P1, key, TEAM_LEADER)).designation;
  const run = s.runs.start(s.ids.P1, { goal: "Ship the importer.", leader });
  assert.deepEqual(await s.propose(grok), { ...PLAN_RECEIVED });
  assert.equal(s.waiting(run.id).run, run.id);
  for (const role of ["worker", "reviewer"]) {
    const w = setup();
    const { run } = await w.started();
    const agent = role === "worker" ? key : "alpha:a2";
    const reviewer = role === "reviewer" ? key : "beta:b2";
    await w.propose(A1, plan({ tasks: [task("parse", { agent, reviewer })] }));
    const facts = async () => (await w.plans.card(w.waiting(run.id).id)).sessions.find((f) => f.session === key)!;
    if (role === "reviewer") {
      assert.match((await facts()).cannotActYet.join(" "), /designated/);
      await w.claims.designate(w.ids.P1, key, REVIEWER);
    }
    assert.deepEqual((await facts()).cannotActYet, []);
  }
});

test("the card says when a named session isn't offered the tool its part needs, from the declarations the dispatcher reads", async () => {
  const s = setup();
  const { run } = await s.started();
  // gamma g1 is listed, in the project and has access, but a Grok session started to collaborate declares no task tool.
  assert.ok(!(peerTools as readonly string[]).includes("claim_task") && !(peerTools as readonly string[]).includes("review_task"));
  await s.claims.designate(s.ids.P1, "gamma:g1", REVIEWER);
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "gamma:g1", reviewer: "beta:b2" }), task("store", { agent: "alpha:a2", reviewer: "gamma:g1" })] }));
  const card = await s.plans.card(s.waiting(run.id).id);
  const facts = new Map(card.sessions.map((f) => [f.session, f]));
  const g1 = facts.get("gamma:g1")!;
  assert.deepEqual([g1.listed, g1.inProject, g1.accessRevoked], ["yes", true, false]);
  assert.deepEqual(g1.cannotActYet, [
    "It isn't offered claim_task, so it can't claim parse. Which tools a session has is set by how its agent connects.",
    "It isn't offered review_task, so it can't review store. Which tools a session has is set by how its agent connects.",
  ]);
  assert.deepEqual([facts.get("alpha:a2")!.cannotActYet, facts.get("beta:b2")!.cannotActYet, card.approvable], [[], [], true]);
  // An agent no integration serves is offered nothing.
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "delta:d1" })] }));
  const unknown = (await s.plans.card(s.waiting(run.id).id)).sessions[0];
  assert.ok(unknown.cannotActYet.some((why) => /claim_task/.test(why)));
});

test("the card says when a named worker is at a limit claim_task would refuse it for, in claim_task's own words", async () => {
  const s = setup();
  const { run } = await s.started();
  const others = ["x1", "x2", "x3"].map((id) => ({ id, title: id, objective: "o", acceptance: ["a"], project: s.ids.P1 }));
  s.ws.create(others);
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2" })] }));
  const waiting = s.waiting(run.id);
  const a2 = async () => (await s.plans.card(waiting.id)).sessions.find((f) => f.session === "alpha:a2")!;
  // Never seen, and the owner approves each claim: nothing against it, and the card says what it can't know.
  assert.deepEqual([(await a2()).cannotActYet, (await a2()).trust, (await a2()).cannotTell.length], [[], null, 1]);
  // As many requests waiting for the owner as it may have.
  s.claims.setSettings(s.ids.P1, { limits: { pendingRequestsPerSession: 1, claimsPerSession: 1 } });
  const asked = await s.call(A2, "claim_task", { task: "x1" });
  assert.equal(asked.state, "pending-approval");
  const words = String((await s.call(A2, "claim_task", { task: "x2" })).refused);
  assert.match(words, /claim requests waiting/);
  // That limit isn't in its way: accepting the plan's offer makes the claim at once and asks for nothing, under Ask and
  // Allow, at any trust and with none ever seen.
  assert.deepEqual((await a2()).cannotActYet, []);
  await s.call({ ...A2, trust: "routing" }, "list_tasks");
  assert.deepEqual((await a2()).cannotActYet, []);
  s.claims.setSettings(s.ids.P1, { mode: "allow" });
  assert.deepEqual((await a2()).cannotActYet, []);
  await s.call(A2, "list_tasks");
  // As many claims as it may hold: the card's words are what the claim is refused with once the plan is approved.
  assert.equal((await s.call(A2, "claim_task", { task: "x3" })).state, "active");
  const held = await a2();
  const id = s.plans.approve(waiting.id, 1).tasks!.parse;
  const refused = await s.call(A2, "claim_task", { task: id });
  assert.equal(refused.code, "session-cap");
  // Said of that identity alone: at routing trust its next call would first lose the claim it has for being corroborated.
  assert.deepEqual(held.cannotActYet, [`At corroborated identity it couldn't claim a task now. claim_task would answer: ${refused.refused}`]);
});

test("the card says which named sessions can't act yet, which are at routing trust, and whether a named reviewer's verdict would count", async () => {
  const s = setup();
  const { run } = await s.started();
  // b2 has called at routing trust; a2 at corroborated. Neither call is about the plan.
  await s.call({ ...B2, trust: "routing" }, "claim_task", { task: "none" });
  await s.call(A2, "claim_task", { task: "none" });
  await s.propose(
    A1,
    plan({
      tasks: [
        task("parse", { agent: "alpha:a2", reviewer: "beta:b2" }),
        task("store", { agent: "alpha:a3", reviewer: "alpha:gone", dependencies: ["parse"] }),
        task("report", { agent: "alpha:a2", reviewer: "alpha:a2" }),
      ],
    }),
  );
  const facts = async () => new Map((await s.plans.card(s.waiting(run.id).id)).sessions.map((f) => [f.session, f]));
  let card = await facts();
  assert.deepEqual([...card.keys()], ["alpha:a2", "alpha:a3", "alpha:gone", "beta:b2"]);
  const a2 = card.get("alpha:a2")!;
  assert.deepEqual(
    [a2.does, a2.reviews, a2.listed, a2.inProject, a2.accessRevoked, a2.trust, a2.reviewerDesignated, a2.verdictWouldCount],
    [["parse", "report"], ["report"], "yes", true, false, "corroborated", false, true],
  );
  assert.deepEqual(a2.cannotActYet, ["It isn't designated to review here. Approving the plan designates nobody."]);
  const a3 = card.get("alpha:a3")!;
  assert.deepEqual([a3.listed, a3.inProject, a3.trust, a3.cannotActYet], ["yes", false, null, ["It isn't in this project now."]]);
  const gone = card.get("alpha:gone")!;
  assert.deepEqual(
    [gone.listed, gone.inProject, gone.verdictWouldCount, gone.cannotActYet],
    ["no", null, null, ["Its agent doesn't list this session now.", "It isn't designated to review here. Approving the plan designates nobody."]],
  );
  const b2 = card.get("beta:b2")!;
  assert.deepEqual([b2.trust, b2.reviewerDesignated, b2.verdictWouldCount], ["routing", false, false]);
  // A session named to review its own task is a note on the card.
  assert.deepEqual(
    (await s.plans.card(s.waiting(run.id).id)).notes.map((n) => [n.code, n.key]),
    [["own-review", "report"]],
  );
  // Designated to review, with the project counting routing-level verdicts, and with access revoked or unreadable.
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  s.claims.setSettings(s.ids.P1, { reviewTrust: "routing" });
  s.access.revoke({ kind: "session", agent: "alpha", sessionId: "a2" });
  s.listing.set("alpha:a3", { unavailable: true });
  card = await facts();
  assert.deepEqual([card.get("beta:b2")!.reviewerDesignated, card.get("beta:b2")!.verdictWouldCount, card.get("beta:b2")!.cannotActYet], [true, true, []]);
  assert.deepEqual(
    [card.get("alpha:a2")!.accessRevoked, card.get("alpha:a2")!.cannotActYet.includes("Its access to Agent Connector is revoked.")],
    [true, true],
  );
  assert.deepEqual(
    [card.get("alpha:a3")!.listed, card.get("alpha:a3")!.inProject, card.get("alpha:a3")!.cannotActYet],
    ["unknown", null, ["Agent Connector couldn't check this session now."]],
  );
  // None of it blocks approval: the owner decides, and approving designates nobody.
  const whole: PlanCard = await s.plans.card(s.waiting(run.id).id);
  assert.deepEqual([whole.approvable, whole.conflicts], [true, []]);
  await assert.rejects(s.plans.card("nope"), /no such plan/);
});

test("the card reads a session's identity trust from its latest observation, whichever record holds it", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2", reviewer: "beta:b2" })] }));
  const b2 = async () => {
    const f = (await s.plans.card(s.waiting(run.id).id)).sessions.find((x) => x.session === "beta:b2")!;
    return [f.trust, f.verdictWouldCount];
  };
  // A write at corroborated trust.
  await s.call(B2, "claim_task", { task: "none" });
  assert.deepEqual(await b2(), ["corroborated", true]);
  // Then its list_tasks at routing trust, which the ledger records with its designation: the later reading is shown.
  await s.call({ ...B2, trust: "routing" }, "list_tasks");
  assert.deepEqual(await b2(), ["routing", false]);
  // A later write at corroborated trust is the latest again, and a later list_tasks at routing after that.
  await s.call(B2, "claim_task", { task: "none" });
  assert.deepEqual(await b2(), ["corroborated", true]);
  await s.call({ ...B2, trust: "routing" }, "list_tasks");
  assert.deepEqual(await b2(), ["routing", false]);
  // With the project counting routing-level verdicts, the same reading counts.
  s.claims.setSettings(s.ids.P1, { reviewTrust: "routing" });
  assert.deepEqual(await b2(), ["routing", true]);
});

test("the card's trust follows a session with no designation too: its last list_tasks counts, also one from before any plan named it", async () => {
  const s = setup();
  const { run } = await s.started();
  const a2 = async () => {
    const f = (await s.plans.card(s.waiting(run.id).id)).sessions.find((x) => x.session === "alpha:a2")!;
    return { trust: f.trust, at: f.trustAt };
  };
  // A write at corroborated trust, then list_tasks at routing trust. Only then does a plan name the session.
  await s.call(A2, "claim_task", { task: "none" });
  await s.call({ ...A2, trust: "routing" }, "list_tasks");
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2" })] }));
  const first = await a2();
  assert.equal(first.trust, "routing");
  // Each later call is the latest at once, whichever it is, and the time says how old the reading is.
  await s.call(A2, "list_tasks");
  const second = await a2();
  assert.equal(second.trust, "corroborated");
  assert.ok(second.at! > first.at!);
  await s.call({ ...A2, trust: "routing" }, "claim_task", { task: "none" });
  assert.equal((await a2()).trust, "routing");
  await s.call(A2, "list_tasks");
  assert.equal((await a2()).trust, "corroborated");
  // One row for a session, however often it calls. Nothing is kept of a session in a project with Team off, and what
  // was kept goes with housekeeping once it is old.
  assert.equal(s.count("SELECT count(*) AS n FROM team_sightings WHERE session = 'alpha:a2'"), 1);
  s.claims.setSettings(s.ids.P2, { mode: "ask" });
  await s.call(A3, "list_tasks");
  assert.equal(s.count("SELECT count(*) AS n FROM team_sightings WHERE session = 'alpha:a3'"), 0);
  s.tick(91 * 24 * 60 * 60_000);
  s.claims.sweep();
  assert.equal(s.count("SELECT count(*) AS n FROM team_sightings"), 0);
});

test("a trust reading housekeeping has removed never brings back an older, higher one", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2" })] }));
  s.ws.create([{ id: "kept", title: "Kept", objective: "o", acceptance: ["a"], project: s.ids.P1 }]);
  const a2 = async () => (await s.plans.card(s.waiting(run.id).id)).sessions.find((x) => x.session === "alpha:a2")!;
  // A write about a task, at corroborated trust: its record is kept with the task. Then a call at routing trust.
  assert.equal((await s.call(A2, "claim_task", { task: "kept" })).ok, true);
  await s.call({ ...A2, trust: "routing" }, "list_tasks");
  assert.equal((await a2()).trust, "routing");
  s.tick(91 * 24 * 60 * 60_000);
  s.claims.sweep();
  assert.ok(s.count("SELECT count(*) AS n FROM work_events WHERE task = 'kept' AND json_extract(actor, '$.session') = 'alpha:a2'") > 0);
  const now = await a2();
  assert.deepEqual([now.trust, now.trustAt, now.verdictWouldCount], [null, null, null]);
  assert.ok(now.cannotTell.some((why) => /90 days/.test(why)));
});

/**
 * Relays of alpha and beta over the agent API's own handler: a session binds at the identity its evidence gives it
 * then, and each of its calls is let through, placed and refused by the dispatcher, under a grant it issued.
 */
function relays(s: ReturnType<typeof setup>) {
  const evidence = new Map<string, TrustLevel>();
  const integrations = new Integrations();
  for (const id of ["alpha", "beta"])
    integrations.register({
      id,
      tools: WORKING_STATE_TOOLS,
      identity: {
        resolve: (c: { envSessionId: string; meta: { relay: string } }) => ({
          ok: true,
          principal: who(id, c.envSessionId, P1, evidence.get(`${id}:${c.envSessionId}@${c.meta.relay}`)),
        }),
        stillMatches: () => true,
        grantContextKey: (c: { envSessionId: string }) => c.envSessionId,
      },
      sessions: {
        list: () => [],
        eligibility: async (sessionId: string) => {
          const seen = await s.sessionNow({ agent: id, sessionId } as AgentSessionPrincipal);
          if (seen && "unavailable" in seen) return { ok: false, unavailable: true, reason: "Not now." };
          return seen ? { ok: true, session: { agent: id, sessionId, title: null, workspace: seen.workspace } } : { ok: false, reason: "Not listed." };
        },
      },
    } as never);
  const held = new Map<string, string>();
  let calls = 0;
  const ask = async (session: string, relay: string, path: string, args: Record<string, unknown>, token = "") => {
    const [integration, envSessionId] = session.split(":");
    let answer: { status: number; body: Record<string, unknown> } | undefined;
    await handleAgentApi(
      { headers: { "x-agent-key": "k", "x-agent-grants": token }, socket: { destroyed: false } } as never,
      { setHeader: () => {}, once: () => {}, destroyed: false } as never,
      path,
      "POST",
      {
        integrations,
        grants: s.grants,
        access: s.access,
        projects: s.projects,
        tools: s.registry,
        bindLimiter: new BindLimiter(),
        agentKey: () => "k",
        readBody: async () => ({ integration, relayId: relay, envSessionId, meta: { relay }, idempotencyKey: `call-${++calls}`, arguments: args }),
        json: (_res: unknown, status: number, body: Record<string, unknown>) => {
          answer = { status, body };
        },
      } as never,
    );
    return answer!;
  };
  /** The session connects over this relay at this identity. False when the dispatcher refuses it. */
  const bind = async (session: string, relay: string, trust: TrustLevel) => {
    // The engine's clock steps once for each reading, so it can be a moment ahead: this connection comes after it.
    while (Date.now() <= s.last()) await new Promise((r) => setTimeout(r, 1));
    evidence.set(`${session}@${relay}`, trust);
    const answer = await ask(session, relay, "/api/v1/agent/bind", {});
    if (answer.status !== 200) return false;
    held.set(`${session}@${relay}`, String(answer.body.grant));
    return true;
  };
  /** One call over this relay, as it is answered: the tool's own answer, or the dispatcher's refusal. */
  const call = async (session: string, relay: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const answer = await ask(session, relay, `/api/v1/agent/tools/${name}`, args, held.get(`${session}@${relay}`));
    return answer.status === 200 ? (answer.body.result as Record<string, unknown>) : { ok: false, code: `http-${answer.status}`, refused: answer.body.error };
  };
  return { bind, call };
}

/** The worker's claim of a task, approved by the owner where the project asks, and its work proposed: the proposal's id. */
async function proposedWork(s: ReturnType<typeof setup>, call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>, id: string) {
  const claimed = await call("claim_task", await s.offered(id));
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const claim = claimed.claim ?? (await s.claims.decideRequest(claimed.request, true)).claim;
  const revision = s.ws.task(id)!.revision;
  const proposed = await call("report_progress", {
    claim,
    proposal: { revision, evidence: [{ label: "PR", ref: "#1" }], report: { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] } },
  });
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  return proposed.proposal as string;
}

test("whether a named reviewer's verdict would count is what review_task says now, by the connection it holds, never by an older listing", async () => {
  const s = setup({ behind: 0 });
  const { run } = await s.started();
  const designation = (await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER)).designation;
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a5", reviewer: "beta:b2" })] }));
  const waiting = s.waiting(run.id);
  const b2 = async () => (await s.plans.card(waiting.id)).sessions.find((f) => f.session === "beta:b2")!;
  const { bind, call } = relays(s);
  await bind("beta:b2", "one", "corroborated");
  assert.equal((await call("beta:b2", "one", "list_tasks")).project, s.ids.P1);
  let f = await b2();
  assert.deepEqual([f.trust, f.verdictWouldCount, f.cannotTell], ["corroborated", true, []]);
  assert.deepEqual([f.trustFrom, f.trustNote], ["connection", null]);
  // It connects again and its identity is only asserted now. It has made no task call since, so the ledger still holds
  // the listing from before. Its next call is decided by the connection it holds.
  await bind("beta:b2", "one", "routing");
  f = await b2();
  assert.deepEqual([f.trust, f.verdictWouldCount, f.trustFrom, f.cannotTell], ["routing", false, "connection", []]);
  assert.match(f.trustNote!, /last call on record came at corroborated identity.*now is at routing/);
  // Two connections at two identities: which one the call comes over isn't known, so neither answer is given.
  await bind("beta:b2", "two", "corroborated");
  f = await b2();
  assert.deepEqual([f.trust, f.trustFrom, f.verdictWouldCount], ["routing", "connection", null]);
  assert.ok(f.cannotTell.some((why) => /routing and corroborated/.test(why)));
  const mixed = f;
  // None: what is left is the last call on record, and the card says that is what it goes by.
  s.grants.revokeSession("beta:b2");
  f = await b2();
  assert.deepEqual([f.trust, f.trustFrom, f.verdictWouldCount], ["corroborated", "record", true]);
  assert.ok(f.cannotTell.some((why) => /isn't connected now/.test(why) && /corroborated/.test(why)));
  // What the review itself answers over each connection, once the plan is approved and the work proposed.
  await bind("alpha:a5", "one", "corroborated");
  const id = s.plans.approve(waiting.id, 1).tasks!.parse;
  const proposal = await proposedWork(s, (name, args) => call("alpha:a5", "one", name, args), id);
  await bind("beta:b2", "one", "routing");
  const taken = await call("beta:b2", "one", "review_task", { designation, proposal });
  assert.deepEqual([taken.ok, taken.wouldCount], [true, false]);
  assert.equal(mixed.verdictWouldCount, null);
});

test("a call on record newer than every check of the connections held is weighed too, and one that is older isn't", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a5", reviewer: "beta:b2" })] }));
  const b2 = async () => {
    const f = (await s.plans.card(s.waiting(run.id).id)).sessions.find((x) => x.session === "beta:b2")!;
    return [f.trust, f.verdictWouldCount];
  };
  const connect = (relay: string, trust: TrustLevel) => s.grants.issue("beta", relay, "b2", { ...B2, trust }, undefined, s.clock());
  await s.call({ ...B2, trust: "routing" }, "list_tasks");
  connect("one", "corroborated");
  assert.deepEqual(await b2(), ["corroborated", true], "the listing at routing trust was before this connection was checked");
  // A later call at routing trust came over a connection that is gone: the next one may come the same way.
  await s.call({ ...B2, trust: "routing" }, "list_tasks");
  assert.deepEqual(await b2(), ["routing", null]);
  // Its connection is checked again after that.
  connect("one", "corroborated");
  assert.deepEqual(await b2(), ["corroborated", true]);
  // A connection that ran out is none.
  s.tick(11 * 60_000);
  assert.deepEqual(await b2(), ["routing", false]);
});

test("the card leaves out claims that have run out, as claim_task does, and every request, and writes nothing to do so", async () => {
  const s = setup({ offers: true });
  const { run } = await s.started();
  s.ws.create(["x1", "x2", "x3"].map((id) => ({ id, title: id, objective: "o", acceptance: ["a"], project: s.ids.P1 })));
  s.claims.setSettings(s.ids.P1, { mode: "allow", limits: { claimsPerSession: 1, pendingRequestsPerSession: 1 } });
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2" }), task("store", { agent: "alpha:a4" })] }));
  const waiting = s.waiting(run.id);
  const against = async (session: string) => (await s.plans.card(waiting.id)).sessions.find((f) => f.session === session)!.cannotActYet;
  // a2 holds its one claim. a4, at routing trust, has its one request, which a plan's offer doesn't need room beside.
  assert.equal((await s.call(A2, "claim_task", { task: "x1" })).state, "active");
  assert.equal((await s.call({ ...A4, trust: "routing" }, "claim_task", { task: "x2" })).state, "pending-approval");
  assert.deepEqual([(await against("alpha:a2")).length, (await against("alpha:a4")).length], [1, 0]);
  // Seen at routing trust, a2 has lost a claim it got for being corroborated: its next call ends that claim first.
  await s.call({ ...A2, trust: "routing" }, "list_tasks");
  assert.deepEqual(await against("alpha:a2"), []);
  await s.call(A2, "list_tasks");
  assert.equal((await against("alpha:a2")).length, 1);
  // A day later both have run out, and nothing has settled them yet.
  s.tick(25 * 60 * 60_000);
  const before = JSON.stringify([s.written(), s.db.prepare("SELECT * FROM work_claim_requests").all(), s.db.prepare("SELECT * FROM work_events").all()]);
  assert.deepEqual([await against("alpha:a2"), await against("alpha:a4")], [[], []]);
  assert.equal(JSON.stringify([s.written(), s.db.prepare("SELECT * FROM work_claim_requests").all(), s.db.prepare("SELECT * FROM work_events").all()]), before);
  assert.equal(s.count("SELECT count(*) AS n FROM work_claims WHERE state = 'active'"), 1);
  const ids = s.plans.approve(waiting.id, 1).tasks!;
  assert.equal((await s.call(A2, "claim_task", await s.offered(ids.parse))).state, "active");
  assert.equal((await s.call({ ...A4, trust: "routing" }, "claim_task", await s.offered(ids.store))).state, "active");
});

test("a named session whose project can't be read now: the card says it can't tell, not that it is somewhere else or here", async () => {
  // Two working trees whose .git file names a repository that can't be reached: one inside project one's folder, which
  // ordinary placement takes for project one, and one in no project's folder, which it takes for none.
  const at = `unreadable-${++setups}`;
  const [inside, outside] = [folder(join("project-one", at)), folder(at)];
  for (const tree of [inside, outside]) writeFileSync(join(tree, ".git"), `gitdir: ${join(root, "gone", at)}\n`);
  const s = setup();
  assert.deepEqual([s.projects.projectNow(inside), s.projects.projectNow(outside)], [undefined, undefined]);
  const { run } = await s.started();
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2", reviewer: "beta:b2" })] }));
  const facts = async () => new Map((await s.plans.card(s.waiting(run.id).id)).sessions.map((f) => [f.session, f]));
  for (const tree of [inside, outside]) {
    for (const session of ["alpha:a2", "beta:b2"]) s.listing.set(session, { workspace: tree });
    const card = await facts();
    for (const f of card.values()) {
      assert.deepEqual([f.listed, f.inProject, f.cannotActYet], ["yes", null, []], `${f.session} in ${tree}`);
      assert.ok(f.cannotTell.some((why) => /which project it is in couldn't be read/.test(why)));
    }
    assert.deepEqual([card.get("beta:b2")!.reviewRole, card.get("beta:b2")!.reviewerDesignated], ["unknown", false]);
  }
  // Nor is a working tree of this project somewhere else, once its .git file is gone and it reads as in no project.
  const own = folder(join("project-one", ".git", "worktrees", at));
  for (const part of ["objects", "refs"]) folder(join("project-one", ".git", part));
  writeFileSync(join(P1, ".git", "HEAD"), "ref: refs/heads/main\n");
  const gone = folder(`${at}-gone`);
  writeFileSync(join(own, "gitdir"), `${join(gone, ".git")}\n`);
  assert.equal(s.projects.projectNow(gone), null);
  s.listing.set("alpha:a2", { workspace: gone });
  const lost = (await facts()).get("alpha:a2")!;
  rmSync(join(P1, ".git"), { recursive: true });
  assert.deepEqual([lost.inProject, lost.cannotActYet, lost.cannotTell.some((why) => /which project it is in couldn't be read/.test(why))], [null, [], true]);
  // Read again: in no project, and then in this one.
  s.listing.set("alpha:a2", { workspace: folder(`${at}-none`) });
  s.listing.set("beta:b2", { workspace: P1 });
  const read = await facts();
  assert.deepEqual([read.get("alpha:a2")!.inProject, read.get("alpha:a2")!.cannotActYet], [false, ["It isn't in this project now."]]);
  assert.deepEqual([read.get("beta:b2")!.inProject, read.get("beta:b2")!.reviewRole], [true, "usable"]);
});

test("the card reads the project of each folder once: sessions that share a folder, and what each could do there, never contradict each other", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER);
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2", reviewer: "beta:b2" }), task("store", { agent: "alpha:a4", reviewer: "beta:b2" })] }));
  const waiting = s.waiting(run.id).id;
  const onlyProject = s.projects.onlyProject.bind(s.projects);
  // The folder can be read at one reading and not at the next, and the other way round.
  for (const certain of [true, false]) {
    let readings = 0;
    s.projects.onlyProject = (folder) => (folder === P1 && readings++ % 2 === Number(certain) ? undefined : onlyProject(folder));
    const { sessions } = await s.plans.card(waiting);
    assert.deepEqual(
      sessions.map((f) => [f.session, f.inProject]),
      ["alpha:a2", "alpha:a4", "beta:b2"].map((session) => [session, certain ? true : null]),
    );
    assert.equal(sessions.at(-1)!.reviewRole, certain ? "usable" : "unknown");
    assert.equal(readings, 1);
  }
});

test("onlyProject is projectNow unless a project on record may be the folder's too, and asks nobody where the folder itself settles it", () => {
  const { projects } = setup();
  const at = `only-${++setups}`;
  /** A repository with one linked working tree: its folder, its own Git folder, the tree and the tree's entry. */
  const repository = (name: string) => {
    // Both are compared with project ids, which are resolved paths.
    const repo = realpathSync.native(folder(join(at, name)));
    for (const part of ["objects", "refs"]) folder(join(at, name, ".git", part));
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    const entry = folder(join(at, name, ".git", "worktrees", "tree"));
    const tree = realpathSync.native(folder(join(at, `${name}-tree`)));
    writeFileSync(join(entry, "commondir"), "../..\n");
    writeFileSync(join(entry, "gitdir"), `${join(tree, ".git")}\n`);
    writeFileSync(join(tree, ".git"), `gitdir: ${entry}\n`);
    return { repo, git: join(repo, ".git"), tree, entry, deep: folder(join(at, `${name}-tree`, "deep")) };
  };
  const [one, two] = [repository("one"), repository("two")];
  for (const { repo } of [one, two]) projects.register(repo);
  const asked: string[] = [];
  const whereabouts = Reflect.get(projects, "whereabouts").bind(projects) as (folder: string, found: unknown) => Whereabouts;
  Reflect.set(projects, "whereabouts", (f: string, found: unknown) => {
    const at = whereabouts(f, found);
    return { ...at, claimedBy: (p: string, counted?: boolean) => (asked.push(p), at.claimedBy(p, counted)) };
  });
  const both = (f: string | null) => [projects.projectNow(f), projects.onlyProject(f)];
  assert.deepEqual(both(null), [null, null]);
  for (const f of [one.repo, one.tree]) assert.deepEqual(both(f), [one.repo, one.repo]);
  assert.equal(asked.length, 0, "nobody was asked: the project is found at the folder itself");
  assert.deepEqual(both(one.deep), [one.repo, one.repo]);
  assert.ok(asked.includes(two.repo));
  // A .git at the folder itself that names another tree's entry, or a repository's own folder, settles nothing.
  writeFileSync(join(one.tree, ".git"), `gitdir: ${two.entry}\n`);
  assert.deepEqual(both(one.tree), [two.repo, undefined]);
  writeFileSync(join(one.tree, ".git"), `gitdir: ${two.git}\n`);
  assert.deepEqual(both(one.tree), [one.tree, undefined]);
  // Gone, the tree is in no project by what is there. Registered as a project of its own, it is that one.
  rmSync(join(one.tree, ".git"));
  assert.deepEqual(
    [both(one.tree), both(one.deep)],
    [
      [null, undefined],
      [null, undefined],
    ],
  );
  projects.register(one.tree);
  assert.deepEqual(
    [both(one.tree), both(one.deep)],
    [
      [one.tree, one.tree],
      [one.tree, one.tree],
    ],
  );
  assert.deepEqual(both(join(root, at, "not-there")), [undefined, undefined]);
});

test("a request waiting for the owner isn't counted against a session, live or about to end: it accepts the plan's offer beside it", async () => {
  const s = setup({ offers: true });
  const { run } = await s.started();
  const lane = s.stream(s.ids.P1, "Lane");
  s.ws.create(["x1", "x2"].map((id) => ({ id, title: id, objective: "o", acceptance: ["a"], project: s.ids.P1 })));
  s.claims.setSettings(s.ids.P1, { limits: { pendingRequestsPerSession: 1, offerExpiresAfterMs: 60_000 } });
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2" }), task("store", { agent: "alpha:a4" })] }));
  const waiting = s.waiting(run.id);
  const against = async (session: string) => (await s.plans.card(waiting.id)).sessions.find((f) => f.session === session)!.cannotActYet.length;
  const pending = () => s.count("SELECT count(*) AS n FROM work_claim_requests WHERE state = 'pending'");
  // a2 asked for a task under an offer the owner made to it; a4 for one delegated in the project's folder.
  const { offer } = await s.claims.offer("x1", s.ws.task("x1")!.revision, "alpha:a2");
  assert.equal((await s.call(A2, "claim_task", { task: "x1", offer })).state, "pending-approval");
  s.ws.transaction(() => s.claims.delegateWithin("x2", lane, IDENTITY, s.clock()));
  assert.equal((await s.call(A4, "claim_task", { task: "x2" })).state, "pending-approval");
  assert.deepEqual([await against("alpha:a2"), await against("alpha:a4"), pending()], [0, 0, 2]);
  // Also once their next write would end them: one's offer has run out, the other's task has had its folder replaced.
  s.tick(61_000);
  s.world.identity = "another-root";
  assert.deepEqual([await against("alpha:a2"), await against("alpha:a4"), pending()], [0, 0, 2]);
  s.world.identity = IDENTITY;
  const ids = s.plans.approve(waiting.id, 1).tasks!;
  assert.equal((await s.call(A2, "claim_task", await s.offered(ids.parse))).state, "active");
  assert.equal((await s.call(A4, "claim_task", await s.offered(ids.store))).state, "active");
  assert.equal(pending(), 1, "a4's request still waits beside the claim");
});

/** A repeatable source of choices, for generated plans. */
function choices(seed: number) {
  let a = seed * 0x9e3779b1;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { pick: <T>(...of: T[]): T => of[Math.floor(next() * of.length)], chance: (p: number) => next() < p };
}

test("what the card says of each named session is what claim_task and review_task then do, over generated plans, connections and histories", async () => {
  const DAY = 24 * 60 * 60_000;
  const levels: TrustLevel[] = ["routing", "corroborated"];
  const met = {
    offered: 0,
    claimed: 0,
    claimRefused: 0,
    claimDepends: 0,
    reviewed: 0,
    reviewRefused: 0,
    counts: 0,
    countsNot: 0,
    countsDepends: 0,
    onRecord: 0,
    scoped: 0,
  };
  for (let seed = 1; seed <= 160; seed++) {
    const { pick, chance } = choices(seed);
    const relation = chance(0.85) ? "none" : pick<"related" | "unknown">("related", "unknown");
    const s = setup({ offers: true, behind: 10 * DAY, related: () => relation });
    const limits = { claimsPerSession: 1, pendingRequestsPerSession: 1, writesPerMinute: 600 };
    s.claims.setSettings(s.ids.P1, {
      mode: "ask",
      team: "ask",
      limits,
      reviewTrust: pick("routing", "corroborated"),
      reviewSeparation: pick("session", "session", "integration"),
    });
    // A run for the whole project, or for one workstream: then its tasks and the designations stand on its folder.
    const scoped = chance(0.4);
    const id = s.stream(s.ids.P1, "Lane");
    const part = scoped ? { scope: id, verify: () => IDENTITY } : undefined;
    const run = s.runs.start(s.ids.P1, { goal: "Go.", leader: (await s.claims.designate(s.ids.P1, "alpha:a1", TEAM_LEADER, part)).designation });
    s.ws.create(Array.from({ length: 2 }, (_, i) => ({ id: `x${i}`, title: `x${i}`, objective: "o", acceptance: ["a"], project: s.ids.P1 })));
    const { bind, call } = relays(s);
    const [worker, reviewer] = ["alpha:a2", pick("beta:b2", "beta:b2", "alpha:a4")];
    const principal = (session: string, trust: TrustLevel) => who(session.split(":")[0], session.split(":")[1], P1, trust);
    const designation = chance(0.85) ? (await s.claims.designate(s.ids.P1, reviewer, REVIEWER, part)).designation : "none";
    // What each did before: ten days ago, and lately. The worker may hold a claim or a request from either time.
    for (const [x, lately] of [false, true].entries()) {
      if (lately) s.tick(10 * DAY);
      for (const session of [worker, reviewer])
        for (let i = pick(0, 1, 2); i > 0; i--) {
          const as = principal(session, pick(...levels));
          if (chance(0.5)) await s.call(as, "list_tasks");
          else await s.call(as, "claim_task", { task: "none" });
        }
      // A claim made at once for its identity is lost at a lesser one: only that makes what the card says depend on it.
      const holds = pick("nothing", "nothing", "claim", "claim", "claim", "approved claim", "request");
      if (holds === "nothing") continue;
      s.claims.setSettings(s.ids.P1, { mode: holds === "claim" ? "allow" : "ask" });
      const got = await s.call(principal(worker, holds === "claim" ? "corroborated" : pick(...levels)), "claim_task", { task: `x${x}` });
      if (holds === "approved claim" && got.request) await s.claims.decideRequest(got.request, true);
    }
    s.claims.setSettings(s.ids.P1, { mode: pick("ask", "allow", "allow") });
    // How each is connected now, before its agent stops listing it, or moves it, or the owner ends its access.
    const over = new Map<string, Map<string, TrustLevel>>();
    for (const session of [worker, reviewer]) {
      const held = new Map(pick<string[]>([], ["one"], ["one", "two"]).map((relay) => [relay, pick(...levels)]));
      for (const [relay, trust] of held) assert.equal(await bind(session, relay, trust), true);
      over.set(session, held);
      const now = chance(0.75) ? "own" : pick<SessionNow>({ workspace: P1_SUB }, { workspace: P2 }, null, { unavailable: true });
      if (now !== "own") s.listing.set(session, now);
      if (chance(0.06)) s.access.revoke({ kind: "session", agent: session.split(":")[0], sessionId: session.split(":")[1] });
    }
    // Strict placement, which a designation for one workstream needs, can refuse a folder the project has.
    s.world.strict = (workspace) => (workspace === P1_SUB ? null : s.projectOf(workspace));
    await bind("alpha:a5", "one", "corroborated");
    await s.propose(
      A1,
      plan({ ...(scoped && { workstream: { existing: id } }), tasks: [task("parse", { agent: worker }), task("store", { agent: "alpha:a5", reviewer })] }),
    );
    const card = await s.plans.card(s.waiting(run.id).id);
    assert.equal(card.approvable, true, JSON.stringify(card.conflicts));
    const ids = s.plans.approve(card.plan.id, 1).tasks!;
    /** The session's next call: over a connection it holds, or over a new one at whatever identity it then has. */
    const next = async (session: string, name: string, args: Record<string, unknown>) => {
      const held = [...over.get(session)!];
      const [relay, came] = held.length ? pick(...held) : (["new", pick(...levels)] as const);
      const bound = held.length > 0 || (await bind(session, relay, came));
      // It reads its tasks first, as a woken session does, and accepts the offer it is then shown.
      if (bound && name === "claim_task") {
        await call(session, relay, "list_tasks", {});
        args = await s.offered(args.task as string);
        if (args.offer) met.offered++;
      }
      const answer = bound ? await call(session, relay, name, args) : { ok: false, code: "bind" };
      const f = card.sessions.find((x) => x.session === session)!;
      const detail = `seed ${seed}, ${came}: ${JSON.stringify({ f, answer })}`;
      // Everything the card holds against a call at that identity, and nothing it only holds against another one.
      const against = [
        ...f.cannotActYet.filter((why) => !/^At \w+ identity/.test(why)),
        ...[...f.cannotActYet, ...f.cannotTell].filter((why) => why.startsWith(`At ${came} identity`)),
      ];
      assert.equal(answer.ok, against.length === 0, detail);
      // What it goes by is one of the connections, or a record of a call that is over, and it says so.
      assert.equal(f.trustFrom === "connection", held.length > 0, detail);
      if (!held.length)
        assert.ok(
          f.cannotTell.some((why) => /isn't connected now/.test(why)),
          detail,
        );
      if (new Set(held.map(([, trust]) => trust)).size === 1) assert.equal(f.trust, came, detail);
      if (f.trustFrom === "record") met.onRecord++;
      return { f, came, answer, against, detail };
    };
    const claimed = await next(worker, "claim_task", { task: ids.parse });
    const words = claimed.against.length === 1 ? /claim_task would answer: (.*)$/.exec(claimed.against[0]) : null;
    if (words && (claimed.f.trustFrom !== "record" || claimed.f.trust === claimed.came)) assert.equal(claimed.answer.refused, words[1], claimed.detail);
    if (claimed.f.cannotTell.some((why) => why.startsWith("At "))) met.claimDepends++;
    met[claimed.answer.ok ? "claimed" : "claimRefused"]++;
    const proposal = await proposedWork(s, (name, args) => call("alpha:a5", "one", name, args), ids.store);
    const reviewed = await next(reviewer, "review_task", { designation, proposal });
    met[reviewed.answer.ok ? "reviewed" : "reviewRefused"]++;
    if (!reviewed.answer.ok) continue;
    if (scoped) met.scoped++;
    const { f, came, answer, detail } = reviewed;
    // A session with no connection may come at another identity than its last call did: only that answer is open.
    if (f.verdictWouldCount === null) met.countsDepends++;
    else if (f.trustFrom === "connection" || f.trust === came) {
      assert.equal(answer.wouldCount, f.verdictWouldCount, detail);
      met[f.verdictWouldCount ? "counts" : "countsNot"]++;
    }
  }
  // Every outcome was met, so the comparison isn't an empty one.
  for (const [outcome, n] of Object.entries(met)) assert.ok(n >= 5, `${outcome}: ${n} of ${JSON.stringify(met)}`);
});

test("the card holds each named reviewer to the review's own separation rule, and says what the review itself would refuse", async () => {
  const flow = async (related: "none" | "related" | "unknown", separation: "session" | "integration") => {
    const s = setup({ related: () => related });
    const { run } = await s.started();
    const a4 = (await s.claims.designate(s.ids.P1, "alpha:a4", REVIEWER)).designation;
    const b2 = (await s.claims.designate(s.ids.P1, "beta:b2", REVIEWER)).designation;
    s.claims.setSettings(s.ids.P1, { mode: "allow", reviewSeparation: separation });
    // a4 is on the worker's integration, b2 on another.
    await s.propose(
      A1,
      plan({ tasks: [task("parse", { agent: "alpha:a2", reviewer: "alpha:a4" }), task("store", { agent: "alpha:a2", reviewer: "beta:b2" })] }),
    );
    const card = await s.plans.card(s.waiting(run.id).id);
    const facts = new Map(card.sessions.map((f) => [f.session, f]));
    // What the review itself answers for the same pairs, once the plan is approved and the work is proposed.
    const ids = s.plans.approve(card.plan.id, 1).tasks!;
    const taken: Record<string, string> = {};
    for (const [key, reviewer, designation] of [
      ["parse", A4, a4],
      ["store", B2, b2],
    ] as const) {
      const held = (await s.call(A2, "claim_task", { task: ids[key] })) as { ok: boolean; claim?: string };
      assert.equal(held.ok, true, JSON.stringify(held));
      const proposed = (await s.call(A2, "report_progress", {
        claim: held.claim,
        proposal: {
          revision: s.ws.task(ids[key])!.revision,
          evidence: [{ label: "PR", ref: "#1" }],
          report: { revision: s.ws.task(ids[key])!.revision, criteria: [{ index: 0, status: "met", evidence: [0] }] },
        },
      })) as { ok: boolean; proposal?: string };
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const review = await s.call(reviewer, "review_task", { designation, proposal: proposed.proposal });
      taken[key] = review.ok ? "taken" : String(review.code);
    }
    return {
      taken,
      notes: card.notes.map((n) => [n.code, n.key]),
      a4: facts.get("alpha:a4")!.cannotActYet,
      b2: facts.get("beta:b2")!.cannotActYet,
      approvable: card.approvable,
    };
  };
  // Another session is enough: both reviewers could review, and the card says nothing against them.
  assert.deepEqual(await flow("none", "session"), { taken: { parse: "taken", store: "taken" }, notes: [], a4: [], b2: [], approvable: true });
  // Another integration is required: the reviewer on the worker's integration is refused by the review, and the card said so.
  const strict = await flow("none", "integration");
  assert.deepEqual(
    [strict.taken, strict.notes, strict.b2, strict.approvable],
    [{ parse: "separation", store: "taken" }, [["review-separation", "parse"]], [], true],
  );
  assert.equal(strict.a4.length, 1);
  assert.match(strict.a4[0], /parse/);
  assert.match(strict.a4[0], /alpha:a2/);
  // The hierarchy can't be read: the review lets nobody through, and the card says it couldn't tell, for both.
  const unknown = await flow("unknown", "session");
  assert.deepEqual(
    [unknown.taken, unknown.notes],
    [
      { parse: "separation-unknown", store: "separation-unknown" },
      [
        ["review-separation-unknown", "parse"],
        ["review-separation-unknown", "store"],
      ],
    ],
  );
  assert.deepEqual([unknown.a4.length, unknown.b2.length], [1, 1]);
  // The reviewer owns, or works for, the worker: refused whatever its integration, and the card said so.
  const owned = await flow("related", "session");
  assert.deepEqual(
    [owned.taken, owned.notes],
    [
      { parse: "separation", store: "separation" },
      [
        ["review-separation", "parse"],
        ["review-separation", "store"],
      ],
    ],
  );
});

// ---- the roles ----

test("the team leader role is a role of its own: the role from before Team keeps its id and its one action", () => {
  assert.notEqual(TEAM_LEADER, OLD_LEADER);
  assert.deepEqual(roleTemplate(OLD_LEADER)?.actions, ["offer"]);
  assert.deepEqual([roleTemplate(TEAM_LEADER)?.actions.includes("offer"), roleTemplate(TEAM_LEADER)?.actions.includes("propose")], [true, true]);
  assert.deepEqual([roleTemplate(OLD_LEADER)?.exclusive, roleTemplate(TEAM_LEADER)?.exclusive], [true, true]);
});

test("an old ledger with the earlier leader role and a live designation of it still starts and still offers; it can't propose or lead a run until appointed again", async (t) => {
  const dir = mkdtempSync(join(root, "old-ledger-"));
  const file = join(dir, "ledger.db");
  const old = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < PLANS.version),
  );
  t.after(() => {
    if (old.isOpen) old.close();
  });
  // Written as the earlier version wrote them: its two roles, and a live designation made from its leader role.
  recordRoles(old, EARLIER_ROLES);
  const placed = new Projects(old);
  placed.register(P1);
  const project = placed.placeUncached(P1)!.project!.id;
  old
    .prepare(
      "INSERT INTO work_project_settings(project, mode, acceptance, offers, review_separation, review_trust, limits, updated_at) VALUES (?, 'ask', 'owner', 'designated', 'session', 'corroborated', '{}', 1)",
    )
    .run(project);
  const oldLeader = "11111111-1111-4111-8111-111111111111";
  const lead = EARLIER_ROLES[0];
  old
    .prepare(
      `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at, scope, scope_identity)
       VALUES (?, ?, 'alpha:a1', 'alpha', ?, ?, ?, ?, 1, 'live', 1, '', NULL)`,
    )
    .run(oldLeader, project, lead.id, lead.label, lead.schema, lead.actions);
  assert.equal(Number((old.prepare("SELECT count(*) AS n FROM work_roles").get() as { n: number }).n), 2);
  old.close();

  const db = openDb(file);
  t.after(() => {
    if (db.isOpen) db.close();
  });
  // It starts: the recorded roles agree with this version's registry, and the designation is as it was.
  const s = setup({ db });
  assert.equal(s.ids.P1, project);
  assert.deepEqual([s.claims.settings(project).mode, s.claims.settings(project).offers, s.claims.settings(project).team], ["ask", "designated", "off"]);
  s.ws.create([{ id: "ready", title: "Ready", objective: "o", acceptance: ["a"], project: s.ids.P1 }]);
  assert.deepEqual(
    (db.prepare("SELECT id FROM work_roles ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id),
    // The three it recorded, and the one this revision adds beside them.
    [OLD_LEADER, TEAM_LEADER, REVIEWER, ...ADDED_ROLES].sort(),
  );
  const kept = db.prepare("SELECT role, actions, state FROM work_designations WHERE id = ?").get(oldLeader) as Record<string, unknown>;
  assert.deepEqual({ ...kept }, { role: OLD_LEADER, actions: '["offer"]', state: "live" });
  // It still offers.
  const offered = await s.claims.assignTask(
    { principal: A1, integration: "alpha", request: "offer-1" },
    { designation: oldLeader, task: "ready", revision: 1, to: "alpha:a2" },
  );
  assert.equal(offered.ok, true, JSON.stringify(offered));
  // It can't propose, so it can't lead a run: the refusal says what the owner can do, and no run is started.
  s.claims.setSettings(s.ids.P1, { team: "ask" });
  assert.throws(
    () => s.runs.start(s.ids.P1, { goal: "Ship it.", leader: oldLeader }),
    (error) => error instanceof ClaimError && error.code === "run-leader-role" && /Appoint it as Team leader/.test(error.message),
  );
  assert.equal(s.runs.openRun(s.ids.P1), null);
  assert.deepEqual(await s.propose(A1), REFUSED);
  assert.equal("run" in (await s.call(A1, "list_tasks")), false);
  // Storage holds the same rule, whatever writes.
  assert.throws(
    () =>
      db
        .prepare(
          "INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at) VALUES ('raw', ?, ?, '', 'g', 'running', 30, 0, 1)",
        )
        .run(project, oldLeader),
    /may propose its plan/,
  );
  // Appointing a team leader replaces the live earlier designation (both may offer, and one session may), and
  // that one leads a run and proposes.
  const next = await s.claims.designate(s.ids.P1, "alpha:a2", TEAM_LEADER);
  assert.deepEqual(next.replaced, [oldLeader]);
  assert.deepEqual(
    { ...(db.prepare("SELECT state, reason FROM work_designations WHERE id = ?").get(oldLeader) as object) },
    { state: "ended", reason: "replaced" },
  );
  const run = s.runs.start(s.ids.P1, { goal: "Ship it.", leader: next.designation });
  assert.deepEqual(await s.propose(A2), { ok: true, state: "received" });
  // The earlier role appointed again replaces the team leader, and the run is left without a leader: that
  // designation can't lead it, by replacement or by the owner naming it.
  const again = await s.claims.designate(s.ids.P1, "alpha:a1", OLD_LEADER);
  assert.deepEqual(again.replaced, [next.designation]);
  assert.equal(s.runs.run(run.id)!.leader, null);
  assert.equal(
    code(() => s.runs.setLeader(run.id, again.designation)),
    "run-leader-role",
  );
  assert.throws(() => db.prepare("UPDATE team_runs SET leader = ? WHERE id = ?").run(again.designation, run.id), /may propose its plan/);
  // The same session appointed as team leader: its earlier designation is replaced, not kept beside it, and the
  // owner names it to lead.
  const reappointed = await s.claims.designate(s.ids.P1, "alpha:a1", TEAM_LEADER);
  assert.deepEqual(reappointed.replaced, [again.designation]);
  assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE project = ? AND state = 'live'", s.ids.P1), 1);
  assert.equal(s.runs.setLeader(run.id, reappointed.designation).leader, reappointed.designation);
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
});

test("a ledger that recorded the role catalogue of the revision below starts here: no recorded role is changed, and its Team leader still leads its run and proposes", async (t) => {
  // No template of this version says anything else of a role the base recorded: a changed role would need a new id.
  for (const r of BASE_ROLES) {
    const template = roleTemplate(r.id)!;
    assert.deepEqual(
      [template.schema, template.label, JSON.stringify(template.actions), template.exclusive ? 1 : 0],
      [r.schema, r.label, r.actions, r.exclusive],
      r.id,
    );
  }
  const dir = mkdtempSync(join(root, "base-roles-"));
  const file = join(dir, "ledger.db");
  const old = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < PLANS.version),
  );
  t.after(() => {
    if (old.isOpen) old.close();
  });
  recordRoles(old, BASE_ROLES);
  const placed = new Projects(old);
  placed.register(P1);
  placed.register(P2);
  const project = placed.placeUncached(P1)!.project!.id;
  old
    .prepare(
      "INSERT INTO work_project_settings(project, mode, acceptance, offers, review_separation, review_trust, team, limits, updated_at) VALUES (?, 'ask', 'owner', 'designated', 'session', 'corroborated', 'ask', '{}', 1)",
    )
    .run(project);
  // A live Team leader and the run it leads, as the base wrote them.
  const baseLeader = "22222222-2222-4222-8222-222222222222";
  const lead = BASE_ROLES[1];
  old
    .prepare(
      `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at, scope, scope_identity)
       VALUES (?, ?, 'alpha:a1', 'alpha', ?, ?, ?, ?, 1, 'live', 1, '', NULL)`,
    )
    .run(baseLeader, project, lead.id, lead.label, lead.schema, lead.actions);
  old
    .prepare(
      "INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at) VALUES ('base-run', ?, ?, '', 'Ship it.', 'running', 30, 0, 1)",
    )
    .run(project, baseLeader);
  const recorded = JSON.stringify(old.prepare("SELECT * FROM work_roles ORDER BY id").all());
  old.close();

  const db = openDb(file);
  t.after(() => {
    if (db.isOpen) db.close();
  });
  // It starts, and the catalogue is as the base recorded it.
  const s = setup({ db });
  assert.equal(recordedRoles(db), recorded);
  assert.deepEqual(
    { ...(db.prepare("SELECT role, actions, state FROM work_designations WHERE id = ?").get(baseLeader) as object) },
    {
      role: "leader-2",
      actions: lead.actions,
      state: "live",
    },
  );
  // The run is led as it was, and its leader reads the plan request and proposes.
  const run = s.runs.openRun(project)!;
  assert.deepEqual([run.id, run.leader, run.state], ["base-run", baseLeader, "running"]);
  const shown = (await s.call(A1, "list_tasks")).run as { id: string; designation: string; needsPlan: boolean };
  assert.deepEqual([shown.id, shown.designation, shown.needsPlan], ["base-run", baseLeader, true]);
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
  assert.equal(s.waiting("base-run").revision, 1);
});

test("a run from before plans whose leader only offers asks for no plan, and its entry tells the owner it needs a Team leader", async (t) => {
  const dir = mkdtempSync(join(root, "offer-only-"));
  const file = join(dir, "ledger.db");
  const old = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < PLANS.version),
  );
  recordRoles(old, BASE_ROLES);
  const placed = new Projects(old);
  placed.register(P1);
  placed.register(P2);
  const project = placed.placeUncached(P1)!.project!.id;
  old
    .prepare(
      "INSERT INTO work_project_settings(project, mode, acceptance, offers, review_separation, review_trust, team, limits, updated_at) VALUES (?, 'ask', 'owner', 'designated', 'session', 'corroborated', 'ask', '{}', 1)",
    )
    .run(project);
  const offering = "33333333-3333-4333-8333-333333333333";
  const role = BASE_ROLES[0];
  old
    .prepare(
      `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at, scope, scope_identity)
       VALUES (?, ?, 'alpha:a1', 'alpha', ?, ?, ?, ?, 1, 'live', 1, '', NULL)`,
    )
    .run(offering, project, role.id, role.label, role.schema, role.actions);
  old
    .prepare(
      "INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at) VALUES ('early-run', ?, ?, '', 'Ship it.', 'running', 30, 0, 1)",
    )
    .run(project, offering);
  old.close();
  const db = openDb(file);
  t.after(() => db.close());
  const s = setup({ db });
  const server = await serve(s);
  t.after(() => server.close());
  const entry = async () =>
    (await server.read("runs", `project=${encodeURIComponent(project)}`)).runs[0] as {
      leader: string | null;
      leaderLacks: string[];
      planBlocked: { code: string; message: string } | null;
    };
  /** What asks for a plan, what the leader is shown and what its proposal gets: one answer. */
  const asked = async () => [needsPlan(db, "early-run"), (await s.plans.ofRun("early-run")).needsPlan, "run" in (await s.call(A1, "list_tasks"))];
  assert.equal(s.runs.openRun(project)!.leader, offering);
  assert.deepEqual(await asked(), [false, false, false]);
  assert.deepEqual(await s.propose(A1, plan(), { run: "early-run", designation: offering }), REFUSED);
  const said = await entry();
  assert.deepEqual([said.leader, said.leaderLacks, said.planBlocked?.code], [offering, ["oversee", "propose"], "run-leader-role"]);
  assert.match(said.planBlocked!.message, /needs a Team leader.*[Aa]ppoint/);
  // Appointed again as Team leader, it leads the run and is asked for the plan.
  const again = (await s.claims.designate(project, "alpha:a1", TEAM_LEADER)).designation;
  assert.deepEqual([(await entry()).leader, (await entry()).planBlocked], [again, null]);
  assert.deepEqual(await asked(), [true, true, true]);
  assert.deepEqual(await s.propose(A1), { ok: true, state: "received" });
});

// ---- upgrade and routes ----

test("upgrading a ledger from before plans keeps its runs and workstreams, and reads every workstream as not hidden with no purpose", (t) => {
  const dir = mkdtempSync(join(root, "upgrade-"));
  const file = join(dir, "ledger.db");
  const old = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < PLANS.version),
  );
  t.after(() => {
    if (old.isOpen) old.close();
  });
  assert.equal(PLANS.version, 42);
  assert.equal(old.prepare("SELECT name FROM sqlite_schema WHERE name = 'team_plans'").get(), undefined);
  // Written as the revision below this one left it: its own role catalogue, row by row, and a workstream made by the
  // owner's own action. This version's engine is not started on the old ledger, so nothing of this version's is in it.
  recordRoles(old, BASE_ROLES);
  const placed = new Projects(old);
  placed.register(P1);
  placed.register(P2);
  const project = placed.placeUncached(P1)!.project!.id;
  const organized = new Workstreams(old, { projects: placed, sessions: () => "top", clock: () => 1 });
  const lane = organized.apply({ action: "create", expectedRevision: organized.snapshot().revision, project, name: "Lane" }).workstream as string;
  const recorded = JSON.stringify(old.prepare("SELECT * FROM work_roles ORDER BY id").all());
  old.close();
  const db = openDb(file);
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const s = setup({ db });
  assert.equal(s.ids.P1, project);
  assert.equal(recordedRoles(db), recorded, "the catalogue it recorded is as it was");
  assert.deepEqual(s.plans.workstreams(s.ids.P1), [], "nothing of Team's is read for a project with Team off");
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  assert.deepEqual(
    s.plans.workstreams(s.ids.P1).map((w) => [w.id, w.name, w.purpose, w.hiddenFromAgents]),
    [[lane, "Lane", "", false]],
  );
  assert.equal(s.count("SELECT count(*) AS n FROM team_plans"), 0);
});

/** The owner's routes over HTTP, read with the workbench key. */
async function serve(s: ReturnType<typeof setup>) {
  const port = await freePort();
  const engine = new Engine(s.db, []);
  s.world.told = () => engine.emit("change");
  const server = startServer({
    db: s.db,
    engine,
    requests: new Requests(),
    webDir: join(root, "no-web"),
    dataDir: mkdtempSync(join(root, "http-")),
    port,
    integrations: new Integrations(),
    workingState: s.ws,
    workClaims: s.claims,
    teamRuns: s.runs,
    teamPlans: s.plans,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((done) => server.once("listening", done));
  return {
    scoped: async (body: unknown) => {
      const base = `http://127.0.0.1:${port}`;
      return fetch(
        base + "/api/v1/working-state/runs/scoped",
        wb({ method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) }),
      );
    },
    read: async (path: "runs" | "plans", query: string) =>
      // biome-ignore lint/suspicious/noExplicitAny: each test reads the fields it names.
      (await (await fetch(`http://127.0.0.1:${port}/api/v1/working-state/${path}?${query}`, wb())).json()) as any,
    /**
     * The owner's act on a plan, and how many times an open page was told of a change by it: the server ends every page's
     * stream when browsers are signed out, which tells them nothing, so all of it was read.
     */
    act: async (body: unknown) => {
      const base = `http://127.0.0.1:${port}`;
      const post = (path: string, sent: unknown) =>
        fetch(`${base}${path}`, wb({ method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(sent) }));
      const stream = await fetch(`${base}/api/stream`, wb());
      assert.equal(stream.status, 200);
      const { status } = await post("/api/v1/working-state/plans", body);
      assert.equal((await post("/api/v1/messaging/sign-out-browsers", { confirmed: true })).status, 200);
      return { status, told: (await stream.text()).split("event: change").length - 1 };
    },
    close: () => new Promise((done) => server.close(done)),
  };
}

test("each of the owner's acts on a plan tells an open page once, and a refused one tells it nothing", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(A1);
  const server = await serve(s);
  try {
    const first = s.waiting(run.id).id;
    assert.deepEqual(await server.act({ action: "edit", plan: first, revision: 1, proposal: plan() }), { status: 200, told: 1 });
    assert.deepEqual(await server.act({ action: "decline", plan: s.waiting(run.id).id, revision: 2 }), { status: 200, told: 1 });
    await s.propose(A1);
    const waiting = s.waiting(run.id).id;
    assert.deepEqual(await server.act({ action: "approve", plan: waiting, revision: 1 }), { status: 409, told: 0 });
    // It creates a workstream, its tasks and their places, and is one change.
    assert.deepEqual(await server.act({ action: "approve", plan: waiting, revision: 3 }), { status: 200, told: 1 });
    const { workstream } = s.plans.plan(waiting)!;
    const hide = { action: "describe-workstream", workstream, hideFromAgents: true };
    assert.deepEqual(
      [await server.act(hide), await server.act(hide)],
      [
        { status: 200, told: 1 },
        { status: 200, told: 0 },
      ],
    );
  } finally {
    await server.close();
  }
});

test("the owner's answer for a run is one reading: a proposal replaced while its sessions are checked shows as it is after, in the list and on the card", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.propose(A1, plan({ tasks: [task("parse", { agent: "alpha:a2" })] }));
  const server = await serve(s);
  type Answer = { needsPlan: boolean; plans: Array<{ id: string; revision: number; state: string }>; card: PlanCard | null };
  const read = async (during: (session: string) => Promise<unknown>) => {
    const asked: string[] = [];
    s.world.asked = async (session) => {
      asked.push(session);
      await during(session);
    };
    try {
      return { answer: (await server.read("plans", `run=${run.id}`)) as Answer, asked };
    } finally {
      s.world.asked = undefined;
    }
  };
  const agrees = (a: Answer) => {
    const waiting = a.plans.filter((p) => p.state === "proposed");
    assert.deepEqual([a.card?.plan.id ?? null, a.card?.plan.state ?? null], [waiting[0]?.id ?? null, waiting[0]?.state ?? null]);
  };
  try {
    // The leader sends another plan, naming another session, while the first one's session is checked.
    const replaced = await read(async (session) => {
      if (session === "alpha:a2") await s.propose(A1, plan({ tasks: [task("store", { agent: "beta:b2" })] }));
    });
    agrees(replaced.answer);
    assert.deepEqual(
      replaced.answer.plans.map((p) => [p.revision, p.state]),
      [
        [2, "proposed"],
        [1, "superseded"],
      ],
    );
    assert.deepEqual(
      replaced.answer.card!.sessions.map((f) => [f.session, f.listed]),
      [["beta:b2", "yes"]],
      "the session it names now was checked too",
    );
    assert.deepEqual(replaced.asked, ["alpha:a2", "beta:b2"]);
    // The owner declines it meanwhile: nothing waits, in the list and in the card alike.
    const declined = await read(async () => {
      s.plans.decline(s.waiting(run.id).id, 2);
    });
    agrees(declined.answer);
    assert.deepEqual([declined.answer.needsPlan, declined.answer.card], [true, null]);
    // A plan replaced at every check still gets an answer: a session not checked by then says it couldn't be.
    await s.propose(A1, plan({ tasks: [task("t0", { agent: "alpha:n0" })] }));
    let n = 0;
    const endless = await read(async () => {
      if (++n < 9) await s.propose(A1, plan({ tasks: [task("t", { agent: `alpha:n${n}` })] }));
    });
    agrees(endless.answer);
    assert.ok(n < 6, `asked ${n} times`);
    assert.equal(endless.answer.card!.sessions[0].listed, "unknown");
  } finally {
    await server.close();
  }
});

test("the workbench routes: the owner reads a run's plans with the card, and approves, edits and declines by plan and revision", async () => {
  const s = setup();
  const { run } = await s.started();
  const lane = s.stream(s.ids.P1, "Lane");
  const elsewhere = s.stream(s.ids.P2, "Other project lane");
  await s.propose(A1);
  const port = await freePort();
  const dataDir = mkdtempSync(join(root, "http-"));
  const server = startServer({
    db: s.db,
    engine: new Engine(s.db, []),
    requests: new Requests(),
    webDir: join(root, "no-web"),
    dataDir,
    port,
    integrations: new Integrations(),
    workingState: s.ws,
    workClaims: s.claims,
    teamRuns: s.runs,
    teamPlans: s.plans,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((done) => server.once("listening", done));
  const base = `http://127.0.0.1:${port}`;
  type Answer = { ok?: boolean; error?: string; code?: string; result?: Record<string, unknown> } & Record<string, unknown>;
  const read = async (query: string, init = wb()) => {
    const res = await fetch(`${base}/api/v1/working-state/plans?${query}`, init);
    return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("json") ? ((await res.json()) as Answer) : {} };
  };
  const post = async (body: unknown, init = wb()) => {
    const res = await fetch(`${base}/api/v1/working-state/plans`, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("json") ? ((await res.json()) as Answer) : {} };
  };
  try {
    const listed = await read(`run=${run.id}`);
    assert.equal(listed.status, 200);
    const card = listed.body.card as PlanCard;
    assert.deepEqual([listed.body.needsPlan, (listed.body.plans as unknown[]).length, card.plan.revision, card.approvable], [false, 1, 1, true]);
    assert.deepEqual(((await read(`plan=${card.plan.id}`)).body.card as PlanCard).taskIds, card.taskIds);
    assert.equal((await read("plan=nope")).status, 404);
    assert.equal((await read("")).status, 400);
    // What the owner writes for agents about a workstream.
    const described = await post({ action: "describe-workstream", workstream: lane, purpose: "A lane.", hideFromAgents: true });
    assert.deepEqual([described.status, described.body.result], [200, { id: lane, name: "Lane", purpose: "A lane.", hiddenFromAgents: true }]);
    assert.deepEqual((await read(`project=${encodeURIComponent(s.ids.P1)}`)).body.workstreams, [
      { id: lane, name: "Lane", purpose: "A lane.", state: "active", hiddenFromAgents: true },
    ]);
    // A project with Team off: its workstreams exist, and nothing of Team's is read or written for it.
    assert.deepEqual((await read(`project=${encodeURIComponent(s.ids.P2)}`)).body, { project: s.ids.P2, workstreams: [] });
    const offProject = await post({ action: "describe-workstream", workstream: elsewhere, purpose: "Not read.", hideFromAgents: true });
    assert.deepEqual([offProject.status, offProject.body.code], [409, "team-off"]);
    assert.equal(s.count("SELECT count(*) AS n FROM team_workstream_notes WHERE workstream = ?", elsewhere), 0);
    assert.deepEqual((await read("run=no-such-run")).body, { run: "no-such-run", needsPlan: false, plans: [], card: null });
    const long = await post({ action: "describe-workstream", workstream: lane, purpose: "x".repeat(201) });
    assert.deepEqual([long.status, long.body.code], [400, "invalid"]);
    // An edit, then a decision on the revision that was shown; any other revision changes nothing.
    const edited = await post({ action: "edit", plan: card.plan.id, revision: 1, proposal: plan({ tasks: [task("only")] }) });
    assert.deepEqual([edited.status, edited.body.result?.revision, edited.body.result?.author], [200, 2, "owner"]);
    const stale = await post({ action: "approve", plan: card.plan.id, revision: 1 });
    assert.deepEqual([stale.status, stale.body.code], [409, "plan-superseded"]);
    const wrong = await post({ action: "approve", plan: edited.body.result?.id, revision: 1 });
    assert.deepEqual([wrong.status, wrong.body.code], [409, "plan-changed"]);
    const approved = await post({ action: "approve", plan: edited.body.result?.id, revision: 2 });
    assert.deepEqual([approved.status, approved.body.result?.state], [200, "approved"]);
    assert.deepEqual(
      s.runs.tasks(run.id).map((t) => t.key),
      ["only"],
    );
    const twice = await post({ action: "approve", plan: edited.body.result?.id, revision: 2 });
    assert.deepEqual([twice.status, twice.body.code], [409, "plan-approved"]);
    assert.deepEqual([(await post({ action: "decline", plan: edited.body.result?.id, revision: 2 })).body.code], ["plan-approved"]);
    assert.equal((await post({ action: "publish" })).status, 400);
    // Only the owner's page: a request without the workbench key is refused before anything is read.
    const bare = await fetch(`${base}/api/v1/working-state/plans?run=${run.id}`);
    assert.ok(bare.status === 401 || bare.status === 403, String(bare.status));
  } finally {
    await new Promise((done) => server.close(done));
  }
});
