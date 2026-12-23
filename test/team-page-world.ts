// A private engine with Team for the Team page: the real claims, runs, plans and workstreams on an in-memory ledger,
// one made-up project, four made-up sessions, and the owner's routes on a port of its own. The page's tests
// (test/team-requests.test.ts) and its screenshots (experiments/team-page/capture.mjs) use the same one, so what a
// picture shows is what the engine answered. No agent runs: a session's part is played through the agent tools' own
// handlers, and its conversation is a transcript this file writes in a temporary folder.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agents/claude.ts";
import { PLAN_SCHEMA, type PlanProposal, type PlanTask } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { offeredTool } from "../src/messaging/agent-api.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { type AgentIntegration, Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { Requests } from "../src/requests.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { startServer } from "../src/server.ts";
import { TeamPlans } from "../src/team-plans.ts";
import { TeamRuns } from "../src/team-runs.ts";
import { WorkClaims } from "../src/working-claims.ts";
import { WORKING_STATE_TOOLS, workingStateTools } from "../src/working-claims-tools.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { WorkingState } from "../src/working-state.ts";
import { sessionStanding, Workstreams } from "../src/workstreams.ts";

const holding = (action: string) => roleTemplates().find((r) => r.actions.includes(action))!.id;
/** The roles the owner can give, found by what they grant. */
export const ROLE = {
  lead: holding("propose"),
  review: holding("review"),
  earlierLead: roleTemplates().find((r) => r.actions.includes("offer") && !r.actions.includes("propose"))!.id,
};

export const planTask = (key: string, title: string, more: Partial<PlanTask> = {}): PlanTask => ({
  key,
  title,
  objective: `${title}.`,
  acceptance: ["It works for a new account.", "Tests cover it."],
  dependencies: [],
  agent: null,
  reviewer: null,
  ...more,
});

export type Player = "lead" | "auth" | "mobile" | "docs";

export function teamWorld(dir: string, server: { port: number; webDir: string; workbenchKey: string; instance: string; team?: boolean }) {
  const folder = join(dir, "my-app");
  const dataDir = join(dir, "engine-data");
  const logs = join(dir, "logs");
  for (const each of [folder, dataDir, logs]) mkdirSync(each, { recursive: true });
  const db = openDb(":memory:");
  const projects = new Projects(db);
  projects.register(folder);
  const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
  const project = projectOf(folder);
  if (!project) throw new Error("The example project has no id.");

  const titles: Record<Player, [agent: string, title: string, trust: TrustLevel]> = {
    lead: ["claude", "Lead the login work", "corroborated"],
    auth: ["codex", "Auth", "corroborated"],
    mobile: ["codex", "Mobile", "routing"],
    docs: ["claude", "Docs and reviews", "corroborated"],
  };
  const players = Object.keys(titles) as Player[];
  const keyOf = (p: Player) => `${titles[p][0]}:${p}`;
  const principal = (p: Player): AgentSessionPrincipal => ({
    kind: "agent-session",
    agent: titles[p][0],
    sessionId: p,
    workspace: folder,
    evidence: [{ kind: "runtime-corroborated", source: "test" }],
    trust: titles[p][2],
  });
  const log = (p: Player) => join(logs, `${p}.jsonl`);
  const insert = db.prepare(
    "INSERT INTO sessions(key, agent, session_id, cwd, file, title, started_at, updated_at, classified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)",
  );
  for (const p of players) {
    writeFileSync(log(p), "");
    insert.run(keyOf(p), titles[p][0], p, folder, log(p), titles[p][1], Date.now() - 3_600_000, Date.now());
  }
  /** Sessions whose agent doesn't list them now, and whose log has gone quiet: they show as closed. */
  const closed = new Set<Player>();

  // Each agent declares the working-state tools, as the real integrations do: the plan's card reads that.
  const declares = { identity: {} as AgentIntegration["identity"], tools: WORKING_STATE_TOOLS };
  const integrations = new Integrations().register({ id: "codex", name: "Codex", ...declares }).register({ id: "claude", name: "Claude Code", ...declares });
  const registry = new AgentTools();
  const access = new AgentAccess(db);
  const engine = new Engine(db, [claude]);
  const changed = () => engine.emit("change");
  const state = new WorkingState(db);
  const streams = new Workstreams(db, {
    projects,
    sessions: sessionStanding(db, ledgerOwners(db, [{ id: "codex", reportsOwnership: true }])),
    onChange: changed,
  });
  const sessionNow = async (p: AgentSessionPrincipal) => {
    const player = players.find((x) => x === p.sessionId);
    return player && !closed.has(player) ? { workspace: folder } : null;
  };
  const runs: TeamRuns = new TeamRuns(db, { settings: (id) => claims.settings(id), onChange: changed });
  const plans: TeamPlans = new TeamPlans(db, {
    state,
    runs,
    workstreams: streams,
    settings: (id) => claims.settings(id),
    projectOf,
    access: (p, integration) => access.check(p, integration).ok,
    sessionNow,
    delegate: (id, scope, folder, at) => claims.delegateWithin(id, scope, folder, at),
    review: () => claims.planReview(),
    offered: (agent, tool) => offeredTool(registry, integrations.get(agent), integrations.get(agent), tool),
    onChange: changed,
  });
  const claims: WorkClaims = new WorkClaims(db, state, {
    access,
    projectOf,
    sessionNow,
    sessionsListed: async () =>
      players.filter((p) => !closed.has(p)).map((p) => ({ agent: titles[p][0], sessionId: p, workspace: folder, title: titles[p][1] })),
    contact: { check: () => "allow", hierarchy: () => "ok" },
    // Every session here is a top-level one of its own.
    related: () => "none",
    scopeIdentity: () => "example-root",
    scopeProject: projectOf,
    team: runs,
    plans,
    onChange: changed,
  });
  const tools = new Map(workingStateTools(claims).map((t) => [t.name, t]));
  for (const tool of tools.values()) registry.register(tool);
  const requests = new Requests();
  let n = 0;
  type Answer = Record<string, any>;
  /** One tool call by a session, through the tool's own handler. A refusal stops the script that made it. */
  const call = async (p: Player, name: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    const tool = tools.get(name)!;
    const answer = (await tool.run({
      principal: principal(p),
      integration: titles[p][0],
      args,
      idempotencyKey: `world-${++n}`,
      meta: undefined,
      grantExpiresAt: 0,
    } as unknown as Parameters<typeof tool.run>[0])) as Answer;
    if (answer.ok === false) throw new Error(`${name} by ${p}: ${JSON.stringify(answer)}`);
    return answer;
  };
  const http = startServer({
    db,
    engine,
    requests,
    webDir: server.webDir,
    dataDir,
    port: server.port,
    integrations,
    workingState: state,
    workClaims: claims,
    workstreams: streams,
    ...(server.team === false ? {} : { teamRuns: runs, teamPlans: plans }),
    launchers: [],
    workbenchKey: server.workbenchKey,
    instance: server.instance,
  });

  let words = 0;
  return {
    db,
    engine,
    claims,
    runs,
    plans,
    streams,
    state,
    requests,
    http,
    project,
    folder,
    keyOf,
    call,
    changed,
    ready: () => (http.listening ? Promise.resolve() : new Promise<void>((done) => http.once("listening", () => done()))),
    /** Adds one message to a session's own conversation, as its agent's log would hold it. */
    say(p: Player, by: "owner" | "agent", text: string, at = Date.now()) {
      const message = by === "owner" ? { role: "user", content: text } : { role: "assistant", content: [{ type: "text", text }] };
      const line = { type: by === "owner" ? "user" : "assistant", uuid: `said-${++words}`, timestamp: new Date(at).toISOString(), message };
      appendFileSync(log(p), `${JSON.stringify(line)}\n`);
    },
    /** The session closes: its agent no longer lists it. */
    close(p: Player) {
      closed.add(p);
      db.prepare("UPDATE sessions SET updated_at = ? WHERE key = ?").run(Date.now() - 7_200_000, keyOf(p));
      changed();
    },
    stream: (name: string) => streams.apply({ action: "create", expectedRevision: streams.snapshot().revision, project, name }).workstream as string,
    /** The session proposes for the project's open run, under the designation that leads it. */
    propose(p: Player, proposal: Omit<PlanProposal, "schema">) {
      const run = runs.list(project).find((r) => r.state !== "ended");
      return call(p, "propose_plan", { run: run?.id, designation: run?.leader, plan: { schema: PLAN_SCHEMA, ...proposal } });
    },
    /**
     * An open run as a ledger from before plans holds it, led by a role from before Team. No run starts so now, but
     * one that was open when the ledger was upgraded keeps its leader. So the rule is lifted for this one row and put
     * back as it was (as in test/team-leader-view.test.ts).
     */
    earlierRun(leader: string, goal: string) {
      const rule = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'team_runs_led_to_plan'").get() as { sql: string };
      db.exec("DROP TRIGGER team_runs_led_to_plan");
      db.prepare(
        "INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at) VALUES ('earlier-run', ?, ?, '', ?, 'running', 30, 0, ?)",
      ).run(project, leader, goal, Date.now());
      db.prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES ('earlier-run', 'start', 'owner', ?, ?)").run(
        JSON.stringify({ leader, turnLimit: 30 }),
        Date.now(),
      );
      db.exec(rule.sql);
      changed();
      return "earlier-run";
    },
    /** The owner gives a session a role for one workstream, as the workstream's details do; and takes it away. */
    async scoped(p: Player, role: string, workstream: string): Promise<string> {
      const { token } = claims.previewScope({ project, kind: "grant", scope: workstream, role, session: keyOf(p) });
      return ((await claims.applyScope(token)) as unknown as { designation: string }).designation;
    },
    async unscoped(designation: string, workstream: string) {
      await claims.applyScope(claims.previewScope({ project, kind: "remove", scope: workstream, designation }).token);
    },
    /** A turn of a session, as the turn records hold it. `ended` null is one still running. */
    turn(p: Player, startedAt: number, ended: string | null) {
      db.prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by) VALUES (?, ?, ?, ?, ?)").run(
        keyOf(p),
        startedAt,
        ended ? startedAt + 5 : null,
        ended,
        ended ? "log" : null,
      );
      changed();
    },
    /** One more task of the project, which no plan made. */
    task: (id: string, title: string) =>
      state.create([
        {
          id,
          title,
          objective: `${title}.`,
          acceptance: ["It is done."],
          assignee: null,
          dependencies: [],
          status: "open",
          blocker: null,
          evidence: [],
          project,
        },
      ]),
    /** A session takes a task and returns its claim. Where the claim waits for the owner, the owner approves it. */
    async claim(p: Player, task: string): Promise<string> {
      const { claim, request } = await call(p, "claim_task", { task });
      if (claim) return claim as string;
      return (await claims.decideRequest(request, true)).claim as string;
    },
    async stop() {
      http.closeAllConnections?.();
      await new Promise<void>((done) => http.close(() => done()));
      db.close();
    },
  };
}
export type TeamWorld = ReturnType<typeof teamWorld>;
