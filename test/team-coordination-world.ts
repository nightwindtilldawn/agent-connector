// A private engine for the project coordinator's tests (docs/adr/0012-project-coordinator-and-team-conversation.md):
// the real claims, runs, plans, workstreams and coordination on one ledger, joined as src/compose.ts joins them, with
// one made-up project that runs its workstreams independently and made-up sessions. No agent runs: a session's part
// is played through the agent tools' own handlers. With `file`, the ledger is on disk, so a second world on the same
// file is the engine after a restart.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PLAN_SCHEMA, type PlanProposal, type PlanTask } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { offeredTool } from "../src/messaging/agent-api.ts";
import { AgentTools, type ToolCall } from "../src/messaging/agent-tools.ts";
import { type AgentIntegration, Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { type DevelopmentSeen, TeamAdoption } from "../src/team-adoption.ts";
import { TeamAttention } from "../src/team-attention.ts";
import { TeamAutonomy } from "../src/team-autonomy.ts";
import { TEAM_RUN_TOOL, teamRunTool } from "../src/team-autonomy-tools.ts";
import { COORDINATE_TOOL, TeamCoordination, teamCoordinateTool } from "../src/team-coordination.ts";
import { TeamPlans } from "../src/team-plans.ts";
import { sessionInLedger, TeamRuns } from "../src/team-runs.ts";
import { type SessionNow, WorkClaims } from "../src/working-claims.ts";
import { WORKING_STATE_TOOLS, workingStateTools } from "../src/working-claims-tools.ts";
import { ClaimError } from "../src/working-errors.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { WorkingState } from "../src/working-state.ts";
import { Workstreams } from "../src/workstreams.ts";

const holding = (action: string) => roleTemplates().find((r) => r.actions.includes(action))!.id;
/** The roles the owner can give, found by what they grant. */
export const ROLE = {
  lead: holding("propose"),
  review: holding("review"),
  directs: holding("direct"),
  reads: roleTemplates().find((r) => r.actions.includes("coordinate") && !r.actions.includes("direct"))!.id,
};

export const planTask = (key: string, more: Partial<PlanTask> = {}): PlanTask => ({
  key,
  title: `Task ${key}`,
  objective: `Do ${key}.`,
  acceptance: [`${key} works`],
  dependencies: [],
  agent: null,
  reviewer: null,
  ...more,
});

/** The code a refused owner's act carries, or null when it went through. */
export const code = (fn: () => unknown): string | null => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ClaimError) return error.code;
    throw error;
  }
  return null;
};

export const codeOf = async (fn: () => Promise<unknown>): Promise<string | null> => {
  try {
    await fn();
  } catch (error) {
    if (error instanceof ClaimError) return error.code;
    throw error;
  }
  return null;
};

let worlds = 0;

export function coordinationWorld(dir: string, opts: { file?: string; sessions?: readonly string[] } = {}) {
  const folder = join(dir, "my-app");
  mkdirSync(folder, { recursive: true });
  const db = openDb(opts.file ?? ":memory:");
  const projects = new Projects(db);
  projects.register(folder);
  const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
  const project = projectOf(folder);
  if (!project) throw new Error("The example project has no id.");
  const access = new AgentAccess(db);
  /** Every session the world knows, in the project's folder: the coordinator, leaders and workers of two providers. */
  const sessions = new Set(opts.sessions ?? ["alpha:coord", "alpha:l1", "alpha:l2", "beta:l3", "beta:l4", "alpha:w1", "beta:w2", "beta:spare"]);
  /** What a test changes of the world: the folder's identity, the sessions their agent lists, and the engine's time. */
  const world: {
    identity: string | null;
    closed: Set<string>;
    trust: Map<string, TrustLevel>;
    elsewhere: Set<string>;
    /** What development coordination would say of the project's branches. Unset: it isn't on for agents here. */
    development?: DevelopmentSeen;
  } = {
    identity: "root-identity",
    closed: new Set(),
    trust: new Map(),
    elsewhere: new Set(),
  };
  const sessionNow = async (p: AgentSessionPrincipal): Promise<SessionNow> => {
    const key = `${p.agent}:${p.sessionId}`;
    return sessions.has(key) && !world.closed.has(key) ? { workspace: folder } : null;
  };
  const who = (key: string): AgentSessionPrincipal => {
    const [agent, sessionId] = key.split(":");
    return {
      kind: "agent-session",
      agent,
      sessionId,
      workspace: world.elsewhere.has(key) ? dir : folder,
      evidence: [{ kind: "runtime-corroborated", source: "test" }],
      trust: world.trust.get(key) ?? "corroborated",
    };
  };
  const integrations = new Integrations();
  for (const id of ["alpha", "beta"])
    integrations.register({ id, identity: {} as AgentIntegration["identity"], tools: [...WORKING_STATE_TOOLS, COORDINATE_TOOL] });
  const registry = new AgentTools();
  const state = new WorkingState(db);
  const time = { now: 1_700_000_000_000 };
  const clock = () => ++time.now;
  let announced = 0;
  const onChange = () => void announced++;
  const runs: TeamRuns = new TeamRuns(db, { settings: (p) => claims.settings(p), scopeIdentity: () => world.identity, clock });
  const streams = new Workstreams(db, { projects, sessions: () => "top", onChange, clock });
  const plans: TeamPlans = new TeamPlans(db, {
    state,
    runs,
    workstreams: streams,
    settings: (p) => claims.settings(p),
    access: (principal, integration) => access.check(principal, integration).ok,
    sessionNow,
    review: () => claims.planReview(),
    offered: (agent, tool) => offeredTool(registry, integrations.get(agent), integrations.get(agent), tool),
    delegate: (id, scope, at, written, component) => claims.delegateWithin(id, scope, at, written, component),
    decided: (decision) => claims.planDecided(decision),
    onChange,
    clock,
  });
  const claims: WorkClaims = new WorkClaims(db, state, {
    access,
    projectOf,
    projectNow: (workspace) => projects.onlyProject(workspace),
    sessionNow,
    scopeIdentity: () => world.identity,
    scopeProject: projectOf,
    contact: { check: () => "allow", hierarchy: () => "ok" },
    related: () => "none",
    team: runs,
    plans,
    teamWork: {},
    clock,
  });
  const coordination = new TeamCoordination(db, {
    claims,
    runs,
    plans,
    state,
    workstreams: streams,
    identity: () => world.identity,
    sessions: { agents: () => ["alpha", "beta"], known: sessionInLedger(db) },
    clock,
    onChange,
  });
  const attention = new TeamAttention(db, { coordination, runs, claims, clock, onChange });
  // The leader's tool as the engine registers it. No run here has an autonomy policy, and the engine's pass is never
  // made, so the parts of it that wake and replace sessions are never reached.
  const autonomy = new TeamAutonomy(db, {
    runs,
    claims,
    leadership: undefined as never,
    wakes: undefined as never,
    presence: async () => "here",
    clock,
    onChange,
  });
  const adoption = new TeamAdoption(db, { autonomy, runs, claims, development: () => world.development, clock, onChange });
  const leaderTool = teamRunTool(autonomy, { attention, adoption });
  const tools = new Map([...workingStateTools(claims), teamCoordinateTool(coordination), leaderTool].map((t) => [t.name, t]));
  for (const tool of tools.values()) registry.register(tool);
  let n = 0;
  const keys = `c${++worlds}-`;
  /** One call through a tool's own handler, as the relay's dispatcher makes it. */
  const call = (session: string, name: string, args: Record<string, unknown> = {}, offered = false) => {
    const principal = who(session);
    // `offered`: only as the engine's registry offers the tool now, as every list and call of a client reads it.
    const tool = offered ? registry.get(name) : tools.get(name);
    if (!tool) return Promise.resolve<Record<string, unknown>>({ ok: false, code: "not-offered" });
    return tool.run({
      principal,
      integration: principal.agent,
      args,
      idempotencyKey: `${keys}k${++n}`,
      meta: undefined,
      grantExpiresAt: Date.now() + 600_000,
      transportCurrent: () => true,
    } as unknown as ToolCall) as Promise<Record<string, unknown>>;
  };
  claims.setSettings(project, { mode: "ask", team: "ask" });
  if (runs.execution(project).mode !== "workstreams") runs.setExecution(project, "workstreams", runs.execution(project).revision);

  /** A workstream's target as the owner's page reads it now: its leader's designation, its run and its epoch. */
  const target = (scope: string) => runs.execution(project).targets.find((t) => t.scope === scope)!;
  /** The owner creates a workstream. */
  const stream = (name: string) => streams.apply({ action: "create", expectedRevision: streams.snapshot().revision, project, name }).workstream as string;
  /** The owner names a workstream's leader, by the owner's own scoped grant. */
  const lead = async (scope: string, session: string) => {
    await claims.applyScope(claims.previewScope({ kind: "grant", project, scope, role: ROLE.lead, session, epoch: target(scope).epoch }).token);
    return target(scope);
  };
  /** The owner starts the workstream's run under its leader. */
  const begin = (scope: string, turnLimit: number, goal = `Goal of ${scope.slice(0, 4)}`) => {
    const t = target(scope);
    return runs.start(project, { goal, scope, leader: t.designation, epoch: t.epoch, turnLimit });
  };
  /** A workstream with its leader and its run, in one step. */
  const workstream = async (name: string, session: string, turnLimit: number) => {
    const scope = stream(name);
    await lead(scope, session);
    return { scope, run: begin(scope, turnLimit), leader: session };
  };
  /**
   * The run has used this many turns: one for each message, as the engine counts them. Each is bound to the run's
   * leader in the generation it is a member in now, as a scoped delivery's own binding is.
   */
  const turnsUsed = (run: string, used: number) => {
    const member = db.prepare("SELECT session, epoch FROM team_membership WHERE run = ? LIMIT 1").get(run) as { session: string; epoch: number };
    const bind = db.prepare("INSERT INTO team_delivery_bindings(message, recipient, run, recipient_epoch, sender_epoch) VALUES (?, ?, ?, ?, 0)");
    const turn = db.prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES (?, ?, ?, 'reserved', ?, ?)");
    for (let i = runs.run(run)!.turnsUsed + 1; i <= used; i++) {
      bind.run(`turn-${run}-${i}`, member.session, run, member.epoch);
      turn.run(`turn-${run}-${i}`, run, folder, time.now, time.now);
    }
  };
  /** The owner appoints the coordinator that may be given authority. */
  const appoint = async (session = "alpha:coord", role = ROLE.directs) => (await claims.designate(project, session, role)).designation;
  /** The owner writes an authority for the coordinator the project has, over these workstreams. */
  const grant = (scope: string[], powers: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    const view = coordination.view(project);
    return coordination.grant(project, {
      designation: view.coordinator?.designation,
      objective: "Keep the three workstreams moving.",
      scope,
      powers,
      minutes: 60,
      expected: view.version,
      ...more,
    });
  };
  /** The coordinator's reading, and one act of its own: `seen.authority` is what it read unless the test says otherwise. */
  const reading = (session = "alpha:coord") => call(session, COORDINATE_TOOL);
  let requests = 0;
  const act = async (kind: string, fields: Record<string, unknown> = {}, session = "alpha:coord") => {
    const { seen, request, reason, ...rest } = fields;
    const authority = coordination.view(project).authority?.revision ?? 0;
    return call(session, COORDINATE_TOOL, {
      act: kind,
      request: (request as string | undefined) ?? `${keys}r${++requests}`,
      reason: (reason as string | undefined) ?? "It keeps the work moving.",
      seen: { authority, ...(seen as Record<string, unknown> | undefined) },
      ...rest,
    });
  };
  /** A run's leader asks the coordinator, takes a request back, and reads its run's status, through its own tool. */
  const ask = (session: string, run: { id: string; leader: string | null }, fields: Record<string, unknown> = {}) =>
    call(session, TEAM_RUN_TOOL, {
      action: "ask-coordinator",
      run: run.id,
      designation: run.leader,
      kind: "turns",
      words: "We need four more turns to finish the review.",
      request: `${keys}q${++requests}`,
      ...fields,
    });
  const takeBack = (session: string, run: { id: string; leader: string | null }, asked: unknown) =>
    call(session, TEAM_RUN_TOOL, { action: "withdraw-request", run: run.id, designation: run.leader, asked });
  const status = (session: string, run: { id: string; leader: string | null }, offered = false) =>
    call(session, TEAM_RUN_TOOL, { action: "status", run: run.id, designation: run.leader }, offered);
  /** The leader of a run proposes a plan for its own workstream. */
  const propose = (session: string, run: { id: string; leader: string | null }, scope: string, tasks: PlanTask[] = [planTask("parse")]) => {
    const proposal: PlanProposal = { schema: PLAN_SCHEMA, workstream: { existing: scope }, tasks };
    return call(session, "propose_plan", { run: run.id, designation: run.leader, plan: proposal });
  };
  const waiting = (run: string) => {
    const plan = plans.waitingFor(run);
    assert.ok(plan, "a plan waits");
    return plan;
  };
  const count = (sql: string, ...params: Array<string | number>) => Number((db.prepare(sql).get(...params) as { n: number }).n);
  return {
    db,
    project,
    folder,
    world,
    time,
    access,
    claims,
    runs,
    plans,
    streams,
    state,
    coordination,
    who,
    call,
    target,
    stream,
    lead,
    begin,
    workstream,
    turnsUsed,
    appoint,
    grant,
    reading,
    act,
    attention,
    autonomy,
    leaderTool,
    ask,
    takeBack,
    status,
    propose,
    waiting,
    count,
    announced: () => announced,
  };
}

export type CoordinationWorld = ReturnType<typeof coordinationWorld>;
