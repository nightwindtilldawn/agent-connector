// A private engine with Team for the Team page: the real claims, runs, plans, workstreams, messenger and wake-ups on
// an in-memory ledger, joined as src/compose.ts joins them, with one made-up project, four made-up sessions, and the
// owner's routes on a port of its own. The page's tests (test/team-requests.test.ts) and its screenshots
// (experiments/team-page/capture.mjs) use the same one, so what a picture shows is what the engine answered. No agent
// runs: a session's part is played through the agent tools' own handlers, a wake-up is handed to a script here, and a
// session's conversation is a transcript this file writes in a temporary folder.
import "./team/homes.ts";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claude } from "../src/agents/claude.ts";
import { type CoordinatorWakeups, PLAN_SCHEMA, type PlanProposal, type PlanTask, type SessionReadiness, WORK_WAKE_REASONS } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { offeredTool } from "../src/messaging/agent-api.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { type AgentIntegration, type Delivery, type Eligibility, Integrations } from "../src/messaging/integration.ts";
import { exchangeBudget, sessionRate } from "../src/messaging/limiters.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { BindLimiter } from "../src/messaging/grants.ts";
import { Grants } from "../src/messaging/grants.ts";
import { PolicyStore } from "../src/messaging/policy.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { Requests } from "../src/requests.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { startServer } from "../src/server.ts";
import { TeamAdoption } from "../src/team-adoption.ts";
import { TeamAttention } from "../src/team-attention.ts";
import { TeamAutonomy } from "../src/team-autonomy.ts";
import { TEAM_RUN_TOOL, teamRunTool } from "../src/team-autonomy-tools.ts";
import { TeamLeadership } from "../src/team-leadership.ts";
import { COORDINATE_TOOL, TeamCoordination, teamCoordinateTool } from "../src/team-coordination.ts";
import { type OvernightFor, teamOvernight } from "../src/team-overnight.ts";
import { TeamRecipients } from "../src/team-recipient.ts";
import { TeamPlans } from "../src/team-plans.ts";
import { type ReportFor, stopsNow, teamReport } from "../src/team-report.ts";
import { openArbitration, ReviewRounds, standingHold } from "../src/team-review-rounds.ts";
import { TeamRuns } from "../src/team-runs.ts";
import { runWaits } from "../src/team-waits.ts";
import { TeamWakes } from "../src/team-wakes.ts";
import { findingsOf, REVIEWER_ROUND } from "../src/team-review-history.ts";
import { tokensBetween, unfinishedCounts } from "../src/turn-records.ts";
import { workerDelegations } from "../src/team-workers.ts";
import { type TeamFolders, teamShows, teamStands, type TurnLogs } from "../src/team-work.ts";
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
  /** The coordinator that can be given authority (ADR 0012). */
  directs: holding("direct"),
  /** The session a run's leader may ask to rule on a held review (docs/team-review-rounds.md). */
  arbitrates: holding("arbitrate"),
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

export function teamWorld(
  dir: string,
  /** `replies`: its sessions take what the owner writes to them from the app. Without it none can be written to, as before the Team room. */
  server: { port: number; webDir: string; workbenchKey: string; instance: string; team?: boolean; replies?: boolean },
) {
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
  /** Sessions whose agent lists them in another folder than the project's now. */
  const elsewhere = new Map<Player, string>();
  const folderOf = (p: Player) => elsewhere.get(p) ?? folder;
  /** The project folder's identity as it is verified now, how often an agent's channel was registered anew, and time gone by for a held message. */
  let rootIdentity: string | null = "example-root";
  const registeredAnew = new Map<string, number>();
  let heldFor = 0;

  // Each agent declares the working-state tools, as the real integrations do: the plan's card reads that.
  const declares = { identity: {} as AgentIntegration["identity"], tools: WORKING_STATE_TOOLS };
  /** What each session's client does with a wake-up, and whether it says it is in a turn. */
  const takes = new Map<Player, "queued" | "refused" | "uncertain">();
  const inTurn = new Set<Player>();
  const woken: Array<{ to: Player; text: string }> = [];
  /** The sessions asked to stop their turn. */
  const stopped: Player[] = [];
  /** An agent whose deliveries billing would refuse now, with why. */
  const refused = new Map<string, string>();
  /** What the owner wrote to a session from the app, where the world takes replies (`server.replies`). */
  const written = new Map<string, Player>();
  /** The sessions whose client refuses what the owner writes to them from the app, and each reply it refused. */
  const noReplies = new Set<Player>();
  const repliesRefused = new Map<string, Player>();
  /** The sessions whose client holds what the owner writes until their turn ends, and each reply it holds. */
  const holdsReplies = new Set<Player>();
  const repliesHeld = new Map<string, { to: Player; text: string; beforePrompt?: () => string | undefined }>();
  /** Why a reply the engine took never reached its session, where the delivery's own last look stopped it. */
  const repliesStopped = new Map<string, string>();
  /** What a session's agent says it does, where a test sets it: else it is told from how recent its log is. */
  const does = new Map<Player, "running" | "idle">();
  let said = 0;
  const write = (p: Player, by: "user" | "assistant", content: unknown, at: number, more: Record<string, unknown> = {}) => {
    const line = { type: by, uuid: `said-${++said}`, timestamp: new Date(at).toISOString(), message: { role: by, content }, ...more };
    appendFileSync(log(p), `${JSON.stringify(line)}\n`);
  };
  const say = (p: Player, by: "owner" | "agent", text: string, at = Date.now()) =>
    by === "owner" ? write(p, "user", text, at) : write(p, "assistant", [{ type: "text", text }], at);
  const integration = (id: string, name: string): AgentIntegration => {
    const mine = (sessionId: string) => players.find((p) => p === sessionId && titles[p][0] === id);
    const info = (p: Player) => ({ agent: id, sessionId: p, title: titles[p][1], workspace: folderOf(p) });
    const delivery: Delivery = {
      get nativeBlocked() {
        return refused.get(id);
      },
      availability: (session) => {
        const p = mine(session);
        return p && !closed.has(p) ? { ok: true, needsWake: false } : { ok: false, reason: "The session isn't open." };
      },
      async dispatch(session, message, opts) {
        const p = mine(session)!;
        const stopped = opts.lastLook?.();
        if (stopped) return { state: "refused", reason: stopped };
        const answer = takes.get(p) ?? "queued";
        if (answer === "refused") return { state: "refused", reason: "The client refused it." };
        woken.push({ to: p, text: message.text });
        return answer === "queued" ? { state: "queued", receipt: message.id } : { state: "uncertain", reason: "The client didn't say." };
      },
      observe: (_session, message) => (message.receipt ? "pending" : "unknown"),
      turnActive: async (session) => inTurn.has(mine(session)!),
    };
    return {
      id,
      name,
      ...declares,
      sessions: {
        async eligibility(sessionId): Promise<Eligibility> {
          const p = mine(sessionId);
          return p && !closed.has(p) ? { ok: true, session: info(p) } : { ok: false, reason: "No such session." };
        },
        folderNow: (sessionId) => (mine(sessionId) ? folder : undefined),
        list: () => players.filter((p) => titles[p][0] === id && !closed.has(p)).map(info),
      },
      delivery,
      // The owner's reply box: what is written reaches the session's own conversation at once, as its client would
      // write it there. Nothing answers it.
      ...(server.replies && {
        replies: {
          send: (session: string, text: string, _billing?: unknown, _owner?: unknown, beforePrompt?: () => string | undefined) => {
            const p = mine(session);
            if (!p || closed.has(p)) return { error: `That ${name} session isn't open.` };
            const reply = `reply-${written.size + repliesRefused.size + repliesHeld.size + 1}`;
            // The engine took it, and the session's client didn't: nothing reaches the conversation.
            if (noReplies.has(p)) {
              repliesRefused.set(reply, p);
              return { id: reply };
            }
            // It is in a turn: its client holds the reply, and nothing is in the conversation yet.
            if (holdsReplies.has(p)) {
              repliesHeld.set(reply, { to: p, text, beforePrompt });
              return { id: reply };
            }
            // The last look, as a real channel asks it just before the prompt is handed over.
            const stopped = beforePrompt?.();
            if (stopped) return { error: stopped };
            written.set(reply, p);
            say(p, "owner", text);
            changed();
            return { id: reply };
          },
          status: (session: string, reply: string) =>
            repliesRefused.get(reply) === mine(session)
              ? { id: reply, state: "refused" as const, reason: repliesStopped.get(reply) ?? "The client refused it." }
              : repliesHeld.has(reply) && repliesHeld.get(reply)?.to === mine(session)
                ? { id: reply, state: "taken" as const }
                : written.get(reply) === mine(session)
                  ? { id: reply, state: "started" as const }
                  : undefined,
          checkedIn: () => new Set<string>(players.filter((p) => titles[p][0] === id && !closed.has(p))),
        },
        workbench: {
          state: (session: string) => {
            const p = mine(session);
            return p && !closed.has(p) ? does.get(p) : undefined;
          },
        },
      }),
      // Codex's turns can be stopped from Agent Connector here, and Claude's can't.
      ...(id === "codex" && {
        interrupt: {
          availability: (session: string) => (inTurn.has(mine(session)!) ? { ok: true as const } : { ok: false as const, reason: "It isn't in a turn." }),
          async request(session: string) {
            stopped.push(mine(session)!);
            return { id: `stop-${stopped.length}` };
          },
          status: () => ({ state: "stopped" as const }),
        },
      }),
    };
  };
  const integrations = new Integrations().register(integration("codex", "Codex")).register(integration("claude", "Claude Code"));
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
  const runs: TeamRuns = new TeamRuns(db, {
    settings: (id) => claims.settings(id),
    reviewerChanged: (change) => claims.reviewerChanged(change),
    agentChanged: (change) => claims.agentChanged(change),
    acted: () => claims.runActed(),
    approved: (task) => claims.taskApproved(task),
    offered: (agent, tool) => offered(agent, tool),
    agents: () => integrations.all().map((i) => i.id),
    planRefused: (run) => claims.planRefused(run),
    onChange: changed,
  });
  /** Tools an agent's client isn't given now, by agent: as when an update takes one away. */
  const lacks = new Map<string, string[]>();
  const offered = (agent: string, tool: string) =>
    lacks.get(agent)?.includes(tool) ? null : offeredTool(registry, integrations.get(agent), integrations.get(agent), tool);
  const plans: TeamPlans = new TeamPlans(db, {
    state,
    runs,
    workstreams: streams,
    settings: (id) => claims.settings(id),
    access: (p, integration) => access.check(p, integration).ok,
    sessionNow,
    delegate: (id, scope, folder, at) => claims.delegateWithin(id, scope, folder, at),
    review: () => claims.planReview(),
    offered,
    decided: (decision) => claims.planDecided(decision),
    shown: (shown) => claims.workstreamShown(shown),
    onChange: changed,
  });
  // Agent messaging is off until the owner turns it on. Here they have.
  const policy = new PolicyStore(dataDir);
  policy.update({ enabled: true });
  const messenger = new Messenger(db, integrations, {
    projects,
    access,
    policy: () => policy.get(),
    limiters: (ledger, exchanges) => [exchangeBudget(exchanges), sessionRate(ledger), runs.limiter],
  });
  const wakes: TeamWakes = new TeamWakes(db, {
    runs,
    integrations,
    access,
    projectNow: (folder) => projects.onlyProject(folder),
    leadsTo: (folder) => projects.leadsTo(folder),
    send: messenger.engineSender("team-wakes"),
    settings: (id) => claims.settings(id),
    // The same answer on every machine, whatever else runs on it.
    freeMemoryMb: () => 100_000,
    onChange: changed,
  });
  const [stands, shows] = [
    teamStands(
      db,
      (run, task) => claims.owes(run, task),
      (run, task) => claims.leaderBlind(run, task),
    ),
    teamShows(db),
  ];
  for (const reason of WORK_WAKE_REASONS) {
    wakes.stands.register(reason, stands[reason]);
    wakes.shows.register(reason, shows[reason]);
  }
  /** Notes that the engine read the session's own log to its end at `at`. */
  const logRead = (session: string, at: number) =>
    void db
      .prepare(
        `INSERT INTO session_files(session, path, own, read_at, through_at) VALUES (?1, 'log of ' || ?1, 1, ?2, ?2)
         ON CONFLICT(session, path) DO UPDATE SET read_at = excluded.read_at, through_at = excluded.through_at`,
      )
      .run(session, at);
  /** Every session's log is read to its end whenever it is asked: the turns are the ones a test records. */
  const readLogs: TurnLogs = {
    async refresh(sessions) {
      for (const each of sessions) logRead(each, Date.now());
    },
    look: (sessions) => new Set(sessions),
  };
  /** Every folder is looked at whenever it is asked, and nothing is found there but what a test records. */
  let looks = true;
  const heldIn = db.prepare("SELECT DISTINCT f.folder FROM team_hold_folders f JOIN team_holds h ON h.hold = f.hold WHERE h.task = ?");
  const looked: TeamFolders = {
    lookAt: async (task, next = []) => ({
      seen: new Set(looks ? heldIn.all(task).map((f) => String(f.folder)) : []),
      never: new Set(),
      next: new Set(looks ? next : []),
    }),
    foldersOf: () => [folder],
    beforeOffer: async (folders) => new Set(looks ? folders : []),
  };
  const claims: WorkClaims = new WorkClaims(db, state, {
    access,
    projectOf,
    projectNow: (folder) => projects.onlyProject(folder),
    sessionNow,
    sessionsListed: async () =>
      players.filter((p) => !closed.has(p)).map((p) => ({ agent: titles[p][0], sessionId: p, workspace: folderOf(p), title: titles[p][1] })),
    // A session's own source says at once whether it is open and where, as Claude Code's and Codex's do. The engine
    // names a standby leader only on that, read inside the designation's own write (docs/team-autonomy.md).
    openNow: (session) => {
      const p = players.find((x) => keyOf(x) === session);
      return !p || closed.has(p) ? false : { workspace: folderOf(p) };
    },
    contact: { check: () => "allow", hierarchy: () => "ok" },
    // Every session here is a top-level one of its own.
    related: () => "none",
    scopeIdentity: () => rootIdentity,
    scopeProject: projectOf,
    team: runs,
    plans,
    teamWork: {
      completed: (task, from, at) => runs.taskCompleted(task, from, at),
      causes: wakes,
      logs: () => readLogs,
      folders: looked,
      offered,
      // Review rounds a run's leader manages, read from the run's policy as it stands when a verdict is given, as
      // src/compose.ts joins it: with no policy that says a number, two change requests in a row wait for the owner.
      leaderRounds: (run, now) => autonomy.leaderRounds(run, now),
      failed: (error) => {
        throw error;
      },
    },
    onChange: changed,
  });
  // What a run may do without asking (docs/team-autonomy.md) and the project's report (docs/team-report.md), so the
  // page's sections for them read a real answer. Nothing here makes the engine's pass: no act is taken by itself.
  const presence = async (session: string) => (closed.has(session.slice(session.indexOf(":") + 1) as Player) ? ("gone" as const) : ("here" as const));
  /** The sessions of which nothing says now whether they are there (`untold`), for the readiness check alone. */
  const untold = new Set<Player>();
  const whereabouts = async (session: string) => (untold.has(session.slice(session.indexOf(":") + 1) as Player) ? ("unknown" as const) : presence(session));
  /** The sessions whose client reported the tool list as it is now (`reports`). None does until a test says so. */
  const reported = new Set<Player>();
  /** Time gone by for what a run may do without asking (`later`): a grace time passes without anybody waiting for it. */
  let ahead = 0;
  // What a connected client reports by itself, for the sessions a test said report: the list as it is now, whole.
  const readiness = async (sessions: Array<{ agent: string; sessionId: string }>) => {
    const yes = { state: true as const };
    const listed: SessionReadiness = {
      supported: yes,
      connected: yes,
      advertised: { ...yes, tools: [...tools.keys()] },
      sessionVerified: yes,
      authorized: yes,
      observedWorking: yes,
      unattributedRelays: 0,
    };
    return new Map(
      sessions.flatMap((s) =>
        players.some((p) => p === s.sessionId && titles[p][0] === s.agent && reported.has(p)) ? [[`${s.agent}:${s.sessionId}`, listed] as const] : [],
      ),
    );
  };
  // Who could lead a run (docs/team-autonomy.md, "Who can lead"), read from this world's own sessions and tools.
  const leadership = new TeamLeadership(db, {
    readiness,
    // The same of one session at the moment a run is handed on.
    advertised: (session) =>
      players.some((p) => `${titles[p][0]}:${p}` === session && reported.has(p)) ? { state: true, tools: [...tools.keys()] } : undefined,
    claims,
    access: (session) => {
      const split = session.indexOf(":");
      const agent = session.slice(0, split);
      return access.check({ kind: "agent-session", agent, sessionId: session.slice(split + 1), workspace: null, evidence: [], trust: "routing" }, agent).ok;
    },
    presence,
    offered,
  });
  const autonomy = new TeamAutonomy(db, {
    runs,
    claims,
    leadership,
    wakes,
    presence,
    onChange: changed,
    clock: () => Date.now() + ahead,
  });
  const report = async (at: string, hours?: number, reader: ReportFor = {}) => {
    const stops = await stopsNow(runs.list(at), (run) => overnight(run, reader));
    return teamReport(
      db,
      {
        runs: (of) => runs.list(of),
        record: (run) => runs.record(run),
        tasks: (run) => claims.runTasks(run),
        project: (task) => state.task(task)?.project ?? null,
        autonomy: (run) => autonomy.view(run),
        acts: (run, from, to) => autonomy.actsIn(run, from, to),
        dependencies: (task) => state.task(task)?.dependencies ?? [],
        findings: (task) => findingsOf(db, task, claims.verdicts(task)),
        unfinished: (sessions, from, to) => unfinishedCounts(db, sessions, from, to),
        tokens: (sessions, from, to) => tokensBetween(db, sessions, from, to),
        stops: (run) => stops.get(run) ?? null,
        clock: () => Date.now(),
      },
      at,
      hours,
      reader,
    );
  };
  // Who a message from the Team page is for (src/team-recipient.ts), by the same listing the claims read.
  /** Whether a session's own source can say at once that it is open: where it can't, the listing a message was held by counts. */
  let tellsAtOnce = true;
  /** A listing that is held back after its rows were collected (`listsSlowly`). */
  let slowListing: { arrived: () => void; go: Promise<void> } | null = null;
  const recipients = new TeamRecipients(db, {
    projectOf,
    access: (p, integration) => access.check(p, integration).ok,
    listed: async () => {
      const rows = players.filter((p) => !closed.has(p)).map((p) => ({ agent: titles[p][0], sessionId: p, workspace: folderOf(p), title: titles[p][1] }));
      // A slow source: the rows are collected, and the answer is long in coming.
      const slow = slowListing;
      if (slow) {
        slow.arrived();
        await slow.go;
      }
      return rows;
    },
    openNow: (session) => {
      const p = players.find((x) => keyOf(x) === session);
      return !tellsAtOnce ? undefined : !p || closed.has(p) ? false : { workspace: folderOf(p) };
    },
    registration: (agent) => {
      const now = integrations.registration(agent);
      return now === null ? null : `${now}${registeredAnew.get(agent) ?? ""}`;
    },
    identity: () => rootIdentity,
    placement: (session) => streams.placementMark(session),
    clock: () => Date.now() + heldFor,
  });
  // The project coordinator's authority (ADR 0012), joined as src/compose.ts joins it.
  /** What waking the coordinator came to, as a walk sets it: the page's part of it. The engine's is tested by itself (test/team-coordinator-wakes.test.ts). */
  let wakeups: CoordinatorWakeups = {
    runs: [],
    hours: 24,
    coordinator: 0,
    leaders: 0,
    tokens: { input: 0, cached: 0, output: 0 },
    unmeasured: 0,
    withoutWake: 0,
    recent: [],
  };
  const coordination = new TeamCoordination(db, {
    wakeups: () => wakeups,
    claims,
    runs,
    plans,
    state,
    workstreams: streams,
    identity: () => rootIdentity,
    onChange: () => engine.emit("change"),
  });
  // What a workstream's leader asks the coordinator (src/team-attention.ts), through the run leader's own tool.
  const attention = new TeamAttention(db, {
    coordination: { attending: (project, workstream, at) => coordination.attending(project, workstream, at) },
    runs,
    claims,
    onChange: changed,
  });
  // Review rounds a run's leader manages, with arbitration (src/team-review-rounds.ts), and what a run's leader adopts
  // (src/team-adoption.ts), through the run leader's own tool as src/compose.ts joins them. Development coordination
  // isn't in this world: nothing of a branch is read.
  const reviewRounds = new ReviewRounds(db, { claims, autonomy, runs, onChange: changed });
  const adoption = new TeamAdoption(db, { autonomy, runs, claims, onChange: changed });
  /** What the project's development coordination is set to, for the readiness check: null while that part isn't there. */
  let developing: { mode: string; wake: boolean; github: boolean } | null = null;
  /**
   * The readiness check for leaving a run unattended (docs/team-overnight.md), put together from each part's own
   * reader as src/compose.ts puts it together. It reads only.
   */
  const overnight = (run: string, reader: OvernightFor = {}) =>
    teamOvernight(
      {
        run: (id) => runs.run(id),
        workstream: (id) => {
          const led = leadership.targetOf(id);
          return led?.scope ? { id: led.scope, name: plans.workstreams(led.project).find((w) => w.id === led.scope)?.name ?? null } : null;
        },
        pausedAll: () => runs.pausedAll().paused,
        messaging: () => policy.get().enabled,
        equipped: async (id, session, known) => {
          const led = leadership.targetOf(id);
          return led && leadership.equipped(led, session, known);
        },
        tasks: (id) => claims.runTasks(id),
        planWaits: (id) => !!plans.waitingFor(id),
        autonomy,
        hold: (task) => standingHold(db, task),
        arbitration: (task) => openArbitration(db, task),
        arbiters: (id, task) => reviewRounds.arbiters(id, task),
        delegations: (id, now) => workerDelegations(db, id, now),
        claimsAsk: (at) => claims.claimsAsk(at),
        waits: (id, now) => runWaits(db, id, now),
        development: () => developing,
        wakes: (id) => wakes.list({ run: id }),
        presence: (session) => whereabouts(session),
        readiness: (sessions) => readiness(sessions),
        coordination: (at) => coordination.view(at),
        asking: (id) => attention.of(id),
        clock: () => Date.now() + ahead,
      },
      run,
      reader,
    );
  const tools = new Map(
    [...workingStateTools(claims), teamCoordinateTool(coordination), teamRunTool(autonomy, { attention, rounds: reviewRounds, adoption })].map((t) => [
      t.name,
      t.name === "list_tasks" ? wakes.watching(t) : t,
    ]),
  );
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
      // The coordinator's tool and the run leader's decide only on a call whose transport and grant are live, as the relay says they are.
      ...((name === COORDINATE_TOOL || name === TEAM_RUN_TOOL) && { transportCurrent: () => true, sessionExpiresAt: () => Date.now() + 60_000 }),
    } as unknown as Parameters<typeof tool.run>[0])) as Answer;
    if (answer.ok === false) throw new Error(`${name} by ${p}: ${JSON.stringify(answer)}`);
    // What the engine does next by itself, after the answer.
    await claims.teamSettled();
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
    ...(server.team === false
      ? {}
      : {
          teamRuns: runs,
          teamPlans: plans,
          teamWakes: wakes,
          teamAutonomy: autonomy,
          teamLeadership: leadership,
          overnight,
          report,
          teamRecipients: recipients,
          teamCoordination: coordination,
        }),
    messaging: {
      policy,
      grants: new Grants(),
      access,
      bindLimiter: new BindLimiter(),
      projects,
      tools: registry,
      messenger,
      agentKey: () => "no-agent-signs-in-here",
    },
    launchers: [],
    workbenchKey: server.workbenchKey,
    instance: server.instance,
  });

  return {
    db,
    engine,
    claims,
    runs,
    plans,
    streams,
    state,
    coordination,
    wakeupsAre: (report: CoordinatorWakeups) => void (wakeups = report),
    autonomy,
    /** The session's client reports the tool list as it is now, as a connected one does by itself; or no longer. */
    reports: (p: Player, on = true) => void (on ? reported.add(p) : reported.delete(p)),
    /** This much time goes by for what a run may do without asking: a session that is gone has been gone that much longer. */
    later: (ms: number) => void (ahead += ms),
    /** The readiness check for leaving a run unattended, as the page's route answers the desktop app's owner. */
    overnight,
    /** Nothing says now whether the session is there, or it can be told again: for the readiness check alone. */
    untold: (p: Player, on = true) => void (on ? untold.add(p) : untold.delete(p)),
    /** The project's development coordination as the readiness check reads it (null: that part isn't there). */
    develops: (as: { mode: string; wake: boolean; github: boolean } | null) => void (developing = as),
    /**
     * What the engine records in a run's history when a reviewer's headless session is taken up again for a next
     * round, or couldn't be (src/team-workers.ts, `reviewerRound`), written as that writes it. No agent of this world
     * has headless sessions, so nothing here takes one up: the record alone is there, for the page to read.
     */
    reviewerRound(run: string, detail: { task: string; proposal: string; session: string; outcome: "resumed" | "not-resumed"; reason?: string }) {
      db.prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES (?, ?, 'engine', ?, ?)").run(
        run,
        REVIEWER_ROUND,
        JSON.stringify(detail),
        Date.now(),
      );
      changed();
    },
    /** One more session of the project, open like the four it begins with. Answers its key. */
    joins(p: string, agent: "codex" | "claude", title: string, trust: TrustLevel = "corroborated"): string {
      const player = p as Player;
      titles[player] = [agent, title, trust];
      players.push(player);
      writeFileSync(log(player), "");
      insert.run(keyOf(player), agent, player, folder, log(player), title, Date.now() - 3_600_000, Date.now());
      changed();
      return keyOf(player);
    },
    /** One pass of the engine over what the owner allowed, as its housekeeping makes. */
    async pass() {
      const acts = await autonomy.pass();
      changed();
      return acts;
    },
    requests,
    http,
    project,
    folder,
    keyOf,
    logRead,
    call,
    changed,
    wakes,
    woken,
    stopped,
    /** The engine has done whatever follows by itself from what happened. */
    settled: () => claims.teamSettled(),
    /** Whether the sessions' folders can be looked at now. */
    looks: (on: boolean) => void (looks = on),
    /** One pass over the wake-ups, as the engine makes on its timer. */
    async wake() {
      await wakes.tick();
      changed();
    },
    /** What the session's client does with the next wake-ups it is given. */
    takes: (p: Player, answer: "queued" | "refused" | "uncertain") => void takes.set(p, answer),
    /** The session's client refuses what the owner writes to it from the app, or takes it again (`server.replies`). */
    refusesReplies: (p: Player, on: boolean) => void (on ? noReplies.add(p) : noReplies.delete(p)),
    /** The session's client holds what the owner writes to it from the app (`server.replies`), or lets all of it in, in order. */
    holdsReplies(p: Player, on: boolean) {
      if (on) return void holdsReplies.add(p);
      holdsReplies.delete(p);
      for (const [reply, held] of [...repliesHeld].filter(([, h]) => h.to === p)) {
        repliesHeld.delete(reply);
        // A held reply is looked at once more when its turn comes, as a real channel does: one that no longer holds reaches nobody.
        const stopped = held.beforePrompt?.();
        if (stopped) {
          repliesRefused.set(reply, p);
          repliesStopped.set(reply, stopped);
          continue;
        }
        written.set(reply, p);
        say(p, "owner", held.text);
      }
      changed();
    },
    /** What the session's agent says it does (`server.replies`), and when anything was last heard of it. */
    does(p: Player, what: "running" | "idle", heardAt = Date.now()) {
      does.set(p, what);
      db.prepare("UPDATE sessions SET updated_at = ? WHERE key = ?").run(heardAt, keyOf(p));
      changed();
    },
    /** One step of a session in its own conversation, as its agent's log would hold it: the call, and with `ended` its result. */
    step(p: Player, name: string, input: Record<string, unknown>, at = Date.now(), ended?: string) {
      const id = `call-${said + 1}`;
      write(p, "assistant", [{ type: "tool_use", id, name, input }], at);
      if (ended !== undefined) write(p, "user", [{ type: "tool_result", tool_use_id: id, content: ended }], at);
    },
    /** How well a session's calls are identified from now on. */
    trust(p: Player, trust: TrustLevel) {
      titles[p][2] = trust;
    },
    /** The session's client says it is in a turn, or no longer. */
    inTurn: (p: Player, on: boolean) => void (on ? inTurn.add(p) : inTurn.delete(p)),
    /** The owner turns agent messaging on or off, as in Settings. */
    messaging(on: boolean) {
      policy.update({ enabled: on });
      changed();
    },
    /** Billing would refuse this agent's deliveries now, for this reason. */
    refuses(agent: string, reason: string | null) {
      if (reason === null) refused.delete(agent);
      else refused.set(agent, reason);
      changed();
    },
    /** An agent's client isn't given these tools now. */
    lacks(agent: string, ...without: string[]) {
      lacks.set(agent, without);
      changed();
    },
    ready: () => (http.listening ? Promise.resolve() : new Promise<void>((done) => http.once("listening", () => done()))),
    /** Adds one message to a session's own conversation, as its agent's log would hold it. */
    say,
    /** The session's client (Claude Code's) tells it how something in the background went: the client's record, with its own marker. */
    notify: (p: Player, text: string, at = Date.now()) => write(p, "user", text, at, { origin: { kind: "task-notification" } }),
    /** The open run has used this many turns: one for each message, as the engine counts them. It never uses fewer again. */
    useTurns(used: number) {
      const run = runs.list(project).find((r) => r.state !== "ended");
      if (!run) throw Error("No run is open.");
      const turn = db.prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES (?, ?, ?, 'reserved', ?, ?)");
      for (let n = run.turnsUsed + 1; n <= used; n++) turn.run(`turn-${run.id}-${n}`, run.id, folder, Date.now(), Date.now());
      changed();
    },
    recipients,
    access,
    /** The session's agent lists it in another folder now (null: in the project's again). */
    moves(p: Player, to: string | null) {
      if (to === null) elsewhere.delete(p);
      else elsewhere.set(p, to);
      changed();
    },
    /** Whether a session's own source says at once that it is open, or only its listing does. */
    tellsAtOnce: (on: boolean) => void (tellsAtOnce = on),
    /** The project's folder is verified as another now (null: it can't be verified). */
    rootIs: (identity: string | null) => void (rootIdentity = identity),
    /**
     * The next listing of sessions collects its rows and then waits, as behind a slow integration. `arrived` settles
     * once a listing waits, and `release` lets it answer and makes listings prompt again.
     */
    listsSlowly() {
      const go = Promise.withResolvers<void>();
      const arrived = Promise.withResolvers<void>();
      slowListing = { arrived: arrived.resolve, go: go.promise };
      return {
        arrived: arrived.promise,
        release() {
          slowListing = null;
          go.resolve();
        },
      };
    },
    /** An agent's channel left and was registered again under the same id. */
    registersAnew: (agent: string) => void registeredAnew.set(agent, (registeredAnew.get(agent) ?? 0) + 1),
    /** This much time goes by for the messages held to a recipient. */
    heldFor: (ms: number) => void (heldFor += ms),
    /** The session closes: its agent no longer lists it. */
    close(p: Player) {
      closed.add(p);
      db.prepare("UPDATE sessions SET updated_at = ? WHERE key = ?").run(Date.now() - 7_200_000, keyOf(p));
      changed();
    },
    /** The session is open again, and its agent lists it. */
    open(p: Player) {
      closed.delete(p);
      db.prepare("UPDATE sessions SET updated_at = ? WHERE key = ?").run(Date.now(), keyOf(p));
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
    /**
     * Many more sessions, each given a part in one workstream: a project as large as the page must hold. They are two
     * agents' by turns, and every title is shared by two sessions of one agent in its workstream, so that only their
     * ids tell them apart. Their ids are as an agent makes them: nothing in one says where it belongs.
     */
    async crowd(workstreams: string[], each: number, role: string): Promise<string[]> {
      const keys: string[] = [];
      for (const [at, workstream] of workstreams.entries())
        for (let n = 0; n < each; n++) {
          // Letters only where it differs, so that a search for a number finds a workstream or a title and no id.
          const code = [...(at * each + n).toString(6).padStart(4, "0")].map((d) => "abcdef"[Number(d)]).join("");
          const p = `fa${code}ce-4c0d-4e55-9a00-${code}${code}${code}` as Player;
          titles[p] = [n % 2 ? "codex" : "claude", `Review part ${n >> 2}`, "corroborated"];
          players.push(p);
          writeFileSync(log(p), "");
          insert.run(keyOf(p), titles[p][0], p, folder, log(p), titles[p][1], Date.now() - 3_600_000, Date.now());
          await this.scoped(p, role, workstream);
          keys.push(keyOf(p));
        }
      changed();
      return keys;
    },
    /** The sessions the owner's replies reached, in the order they were written. */
    reached: () => [...written.values()].map(keyOf),
    async unscoped(designation: string, workstream: string) {
      await claims.applyScope(claims.previewScope({ project, kind: "remove", scope: workstream, designation }).token);
    },
    /**
     * A turn of a session, as the turn records hold it. `ended` null is one still running: the same turn given again
     * with an ending ends it. With `files`, what it changed was measured in full. `looked`: its folder had been looked
     * at before it began.
     */
    async turn(p: Player, startedAt: number, ended: string | null, files?: Array<{ path: string; status: string }>, looked = true) {
      const endedAt = ended ? Math.max(startedAt, Date.now()) : null;
      const measured = files
        ? Number(
            db
              .prepare("INSERT INTO turn_changes(session, turn_at, end_at, status, files) VALUES (?, ?, ?, 'complete', ?)")
              .run(keyOf(p), startedAt, endedAt, JSON.stringify(files.map((f) => ({ ...f, attributed: true })))).lastInsertRowid,
          )
        : null;
      const closed = db
        .prepare(
          "UPDATE turn_records SET ended_at = ?, ended = ?, closed_by = 'log' WHERE session = ? AND started_at = ? AND ended_at IS NULL AND ? IS NOT NULL",
        )
        .run(endedAt, ended, keyOf(p), startedAt, ended).changes;
      /** What a look at its folder from before the turn found beside its measurement: nothing. */
      const compared = () => {
        if (!looked || claims.settings(project).team === "off") return;
        const { id } = db.prepare("SELECT id FROM turn_records WHERE session = ? AND started_at = ?").get(keyOf(p), startedAt) as { id: number };
        db.prepare("INSERT OR IGNORE INTO team_turn_checks(turn, state) VALUES (?, 'under-way')").run(id);
        if (ended) db.prepare("UPDATE team_turn_checks SET state = 'complete', files = '[]' WHERE turn = ? AND state = 'under-way'").run(id);
      };
      if (closed) {
        compared();
        claims.turnsChanged();
        await claims.teamSettled();
        return changed();
      }
      db.prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, changes, changes_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        keyOf(p),
        startedAt,
        endedAt,
        ended,
        ended ? "log" : null,
        measured === null ? "none" : "recorded",
        measured,
      );
      compared();
      claims.turnsChanged();
      await claims.teamSettled();
      changed();
    },
    /** A turn in which the session reads its tasks and does nothing about them. */
    async idle(p: Player) {
      // What it did before is before this turn, not in the same millisecond.
      await new Promise((done) => setTimeout(done, 5));
      const at = Date.now();
      await call(p, "list_tasks");
      await this.turn(p, at, "finished", []);
    },
    /** The engine's housekeeping, as it runs once a minute. */
    async housekeeping() {
      claims.sweep();
      await claims.teamSettled();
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
    /** The engine stops answering, and answers again on the same port with everything it had. */
    away: () =>
      new Promise<void>((done) => {
        http.close(() => done());
        http.closeAllConnections?.();
      }),
    back: () => new Promise<void>((done) => void http.listen(server.port, "127.0.0.1", () => done())),
    async stop() {
      // What the engine still had to do by itself is done before its ledger closes.
      await claims.teamSettled();
      http.closeAllConnections?.();
      await new Promise<void>((done) => http.close(() => done()));
      db.close();
    },
  };
}
export type TeamWorld = ReturnType<typeof teamWorld>;
