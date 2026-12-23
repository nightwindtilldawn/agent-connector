// The rehearsal harness for Team (docs/adr/0007-team-coordination-loop.md, milestone M8): a real engine on a real
// ledger in a folder of its own, with test agents (test/team/agents.ts) in place of live ones.
//
// The engine is put together as src/main.ts puts it together: the same classes, the same tools, the same server and
// routes, the billing gate around every delivery and reply. Three things differ, and only these:
//   - the agents are test agents, so no provider process is started and no request leaves this computer;
//   - what main.ts does on timers (reading logs, settling deliveries, housekeeping) runs when tick() is called;
//   - the clock is the test's: every Date in this process reads it, and it moves only when the harness moves it.
// The owner acts only through the workbench's own routes, with the workbench credential, and every such action is
// counted. Test agents act only through the relay client and the agent API.
//
// main.ts is a script, so its wiring can't be imported: compose() below repeats it. Keep the two in step.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { appBearer } from "../../app/engine.mjs";
import { Billing } from "../../src/billing.ts";
import { type Db, openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { AgentAccess } from "../../src/messaging/access.ts";
import { ensureAgentKey } from "../../src/messaging/agent-key.ts";
import { AgentTools, whoamiTool } from "../../src/messaging/agent-tools.ts";
import { Contact } from "../../src/messaging/contact.ts";
import { BindLimiter, Grants } from "../../src/messaging/grants.ts";
import { Integrations, isUnavailable } from "../../src/messaging/integration.ts";
import { Messenger } from "../../src/messaging/messenger.ts";
import { getRepliesTool, listSessionsTool, sendMessageTool } from "../../src/messaging/messaging-tools.ts";
import { PolicyStore } from "../../src/messaging/policy.ts";
import { directoryId } from "../../src/messaging/project-consent.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { SessionView } from "../../src/messaging/session-view.ts";
import { nativeRoot } from "../../src/native-start.ts";
import { Requests } from "../../src/requests.ts";
import { startServer } from "../../src/server.ts";
import { removeServerFile } from "../../src/server-file.ts";
import { ledgerOwners } from "../../src/session-hierarchy.ts";
import { TurnChanges } from "../../src/turn-changes.ts";
import { ensureWorkbenchKey } from "../../src/workbench-auth.ts";
import { WorkClaims } from "../../src/working-claims.ts";
import { callerOf, workingStateTools } from "../../src/working-claims-tools.ts";
import { WorkGuidelines } from "../../src/working-guidelines.ts";
import { guidelinesTool } from "../../src/working-guidelines-tools.ts";
import { hierarchyRelation } from "../../src/working-reviews.ts";
import { WorkingState } from "../../src/working-state.ts";
import { checkouts } from "../../src/workstream-checkouts.ts";
import { sessionStanding, Workstreams } from "../../src/workstreams.ts";
import { TestAgents, type TestAgentSpec } from "./agents.ts";

/** The two test agents every rehearsal has: one the engine can corroborate, as Claude Code, and one it can only route, as Codex. */
export const STEADY: TestAgentSpec = { id: "test-steady", name: "Steady", identity: "corroborated" };
export const ROUTED: TestAgentSpec = { id: "test-routed", name: "Routed", identity: "routing" };

/** Where a rehearsal's clock starts: a fixed moment, so every record of a run reads the same each time. */
export const REHEARSAL_START = Date.UTC(2026, 11, 23, 9, 0, 0);

/** A port the system just handed out (test/workbench-client.ts explains why never a fixed one). */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as { port: number };
  await new Promise((r) => s.close(r));
  return port;
}

/** The parts of one running engine, as src/main.ts names them. A later milestone's part is added here and in tick(). */
export interface EngineParts {
  db: Db;
  engine: Engine;
  integrations: Integrations;
  projects: Projects;
  access: AgentAccess;
  messenger: Messenger;
  grants: Grants;
  tools: AgentTools;
  workingState: WorkingState;
  workClaims: WorkClaims;
  workGuidelines: WorkGuidelines;
  workstreams: Workstreams;
  turnChanges: TurnChanges;
  server: Server;
  port: number;
}

export interface OwnerAction {
  phase: "setup" | "run";
  action: string;
}

export interface HarnessOptions {
  /** The data folder. By default a new folder under the system's temporary folder, removed by close(). */
  dataDir?: string;
  /** Where the clock starts (default REHEARSAL_START). */
  start?: number;
  /** Whether the workbench key is the data folder's own (so `npm run open` can sign a browser in) or one made for this run. */
  ownKey?: boolean;
  /** The port to serve on (default: one the system hands out). */
  port?: number;
  /** The built page's folder, for a harness someone looks at. */
  webDir?: string;
}

let clockOwner: Harness | null = null;

export class Harness {
  readonly root: string;
  readonly dataDir: string;
  /** The one project of a rehearsal: a folder the owner registers. */
  readonly project: string;
  readonly agents: TestAgents;
  readonly owner: Owner;
  private readonly ownsRoot: boolean;
  private readonly options: HarnessOptions;
  /** This run's id (src/server.ts): fixed for a test, random for a harness someone signs a browser in to. */
  private readonly instance: string;
  private readonly workbenchKey: string;
  private current: EngineParts | null = null;
  /** What each engine start hooked onto this process's exit (src/server.ts): unhooked when that engine stops. */
  private exitHooks: Array<(...args: any[]) => void> = [];
  private ticking = false;
  private clockHeld = true;

  private constructor(options: HarnessOptions) {
    this.options = options;
    this.ownsRoot = options.dataDir === undefined;
    if (options.dataDir) mkdirSync(options.dataDir, { recursive: true });
    this.root = realpathSync.native(options.dataDir ?? mkdtempSync(join(tmpdir(), "ac-team-")));
    this.dataDir = options.dataDir ? this.root : join(this.root, "data");
    this.project = join(this.root, "project");
    for (const dir of [this.dataDir, this.project]) mkdirSync(dir, { recursive: true });
    if (clockOwner) throw new Error("Another rehearsal harness is open in this process: close it first.");
    clockOwner = this;
    mock.timers.enable({ apis: ["Date"], now: options.start ?? REHEARSAL_START });
    this.workbenchKey = options.ownKey ? ensureWorkbenchKey(this.dataDir) : "7e577e577e577e577e577e577e577e577e577e577e577e57";
    this.instance = options.ownKey ? randomBytes(16).toString("hex") : "5eed5eed5eed5eed5eed5eed5eed5eed";
    this.agents = new TestAgents({
      logDir: join(this.root, "agent-logs"),
      dataDir: this.dataDir,
      now: () => Date.now(),
      advance: (ms) => this.advance(ms),
      logged: () => this.read(),
    });
    this.agents.agent(STEADY).agent(ROUTED);
    this.owner = new Owner(this);
  }

  /** A new harness with its engine started. */
  static async open(options: HarnessOptions = {}): Promise<Harness> {
    const h = new Harness(options);
    try {
      await h.start();
    } catch (error) {
      await h.close();
      throw error;
    }
    return h;
  }

  /** The running engine's parts. Throws while the engine is stopped. */
  get parts(): EngineParts {
    if (!this.current) throw new Error("The rehearsal's engine is stopped.");
    return this.current;
  }

  get running(): boolean {
    return this.current !== null;
  }

  now(): number {
    return Date.now();
  }

  /** Moves the clock on. Nothing runs because of it until the next tick. Once the clock is released, time moves by itself. */
  advance(ms: number) {
    if (this.clockHeld) mock.timers.setTime(Date.now() + ms);
  }

  /** Gives the clock back, so time runs as usual from now on: for a harness someone looks at. */
  releaseClock() {
    if (!this.clockHeld) return;
    this.clockHeld = false;
    mock.timers.reset();
    if (clockOwner === this) clockOwner = null;
  }

  /**
   * Keeps the engine going by itself, as src/main.ts does on its timers: queued turns run as they come, and a pass
   * every two seconds. Returns what stops it.
   */
  serve(): () => void {
    const pump = () => {
      void (async () => {
        await this.agents.run();
        await this.tick();
      })().catch((error) => console.error("[rehearsal]", error));
    };
    this.agents.onQueued = () => setImmediate(pump);
    const timer = setInterval(pump, 2000);
    pump();
    return () => {
      clearInterval(timer);
      this.agents.onQueued = undefined;
    };
  }

  /** Starts an engine on the ledger in the data folder: the first, or the next after stop(). */
  async start() {
    if (this.current) throw new Error("The rehearsal's engine is already running.");
    this.current = await this.compose();
    await this.read();
  }

  /**
   * Stops the engine where it stands, as a process that ends: its server stops answering and its ledger closes, with
   * no housekeeping first. The test agents and their logs stay, as real agents' do.
   */
  async stop() {
    const parts = this.current;
    if (!parts) return;
    this.current = null;
    // An engine that ends takes its process with it. This one doesn't, so its hooks on the process's exit go here.
    // The server file stays, as it does after an engine that ended without a goodbye.
    for (const hook of this.exitHooks.splice(0)) process.off("exit", hook);
    parts.server.closeAllConnections();
    await new Promise<void>((r) => parts.server.close(() => r()));
    await parts.turnChanges.settled().catch(() => {});
    parts.db.close();
  }

  /** Stops the engine, removes what the harness made, and gives the clock back. */
  async close() {
    await this.stop();
    this.releaseClock();
    // The folder of a harness someone named is theirs to keep: only this engine's own server file goes.
    if (!this.ownsRoot) removeServerFile(this.dataDir);
    if (this.ownsRoot) rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  /** The engine reads what the agents' logs gained, and measures the turns that ended (main.ts does this every 2 s). */
  async read() {
    const parts = this.current;
    if (!parts) return;
    parts.engine.discover();
    parts.engine.poll();
    await parts.turnChanges.settled();
  }

  /** One pass of what src/main.ts runs on timers: logs read, deliveries settled, housekeeping. */
  async tick() {
    const parts = this.current;
    if (!parts || this.ticking) return;
    this.ticking = true;
    try {
      await this.read();
      parts.messenger.follow();
      await parts.messenger.followPulls();
      parts.grants.sweep();
      parts.workClaims.sweep();
      parts.workGuidelines.sweep();
      await parts.workClaims.sweepOffers();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Runs until nothing is left to do: queued turns one at a time, a pass of the engine's timers after each batch,
   * and, when nothing is queued, the clock moved on (for what the engine holds back for a while, such as the
   * leader's grouped wake-up) and another pass. Returns how many turns ran.
   */
  async settle({ idleAdvanceMs = 61_000, idleAdvances = 2 }: { idleAdvanceMs?: number; idleAdvances?: number } = {}): Promise<number> {
    let turns = 0;
    for (let idle = 0; ; ) {
      const ran = await this.agents.run();
      turns += ran;
      await this.tick();
      if (!this.current) return turns;
      if (ran || this.agents.queued().length) {
        idle = 0;
        continue;
      }
      if (idle++ >= idleAdvances) return turns;
      this.advance(idleAdvanceMs);
    }
  }

  /** A request with the workbench credential, as the desktop app sends it. */
  async workbench(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const { port } = this.parts;
    const bearer = appBearer(this.workbenchKey, { pid: process.pid, instance: this.instance });
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  get url(): string {
    return `http://127.0.0.1:${this.parts.port}`;
  }

  // src/main.ts, from `const db = openDb(ledger)` to `startServer(...)` and the wiring in begin(), for test agents.
  private async compose(): Promise<EngineParts> {
    const dataDir = this.dataDir;
    const db = openDb(join(dataDir, "ledger.db"));
    const transcripts = this.agents.transcriptAgents();
    const engine = new Engine(db, transcripts);
    const integrations = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, transcripts) });
    for (const integration of this.agents.integrations()) integrations.register(integration);
    const access = new AgentAccess(db);
    const projects = new Projects(db);
    const policy = new PolicyStore(dataDir);
    const messenger = new Messenger(db, integrations, { projects, access, policy: () => policy.get() });
    const toolDeps = {
      messenger,
      view: new SessionView(integrations, projects, access),
      integrations,
      policy: () => policy.get(),
      seesPeerReadiness: (call: Parameters<typeof callerOf>[0]) => workClaims.couldAct(callerOf(call), "offer"),
    };
    const tools = new AgentTools()
      .register(whoamiTool)
      .register(listSessionsTool(toolDeps))
      .register(sendMessageTool(toolDeps))
      .register(getRepliesTool(toolDeps));
    const workingState = new WorkingState(db);
    const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
    const hierarchy = hierarchyRelation(ledgerOwners(db, transcripts));
    const workClaims: WorkClaims = new WorkClaims(db, workingState, {
      scopeIdentity: (project) => nativeRoot(projects, project),
      scopeProject: (folder) => (folder ? (projects.contactPlacement(folder)?.project?.id ?? null) : null),
      access,
      projectOf,
      sessionNow: async (principal, integration) => {
        const sessions = integrations.get(integration)?.sessions;
        const eligible = sessions ? await sessions.eligibility(principal.sessionId) : null;
        if (eligible?.ok) return { workspace: eligible.session.workspace };
        return isUnavailable(eligible) ? { unavailable: true } : null;
      },
      sessionsListed: async () => {
        const listed = [];
        for (const integration of integrations.all())
          for (const s of (await integration.sessions?.list?.()) ?? []) if (s.agent === integration.id) listed.push(s);
        return listed;
      },
      contact: new Contact({
        integrations,
        records: { projects, access, exchanges: messenger.exchanges, journal: messenger.journal },
        policy: () => policy.get(),
      }),
      related: (a, b) => hierarchy(a, b),
      onChange: () => engine.emit("change"),
    });
    const workGuidelines = new WorkGuidelines(db, { access, projectOf, onChange: () => engine.emit("change") });
    projects.onUnregister = (project) => {
      workClaims.suspendProject(project);
    };
    for (const tool of workingStateTools(workClaims, workGuidelines)) tools.register(tool);
    tools.register(guidelinesTool(workGuidelines));
    const workstreams = new Workstreams(db, {
      projects,
      sessions: sessionStanding(db, ledgerOwners(db, transcripts), integrations),
      checkouts: checkouts({ projects, identify: (path) => directoryId(path, !db.isTransaction) }),
      onChange: () => engine.emit("change"),
    });
    const grants = new Grants();
    const agentKey = ensureAgentKey(dataDir);
    const turnChanges = new TurnChanges(db, engine, dataDir);
    engine.on("turn", (e) => turnChanges.onTurn(e));
    const port = this.options.port ?? (await freePort());
    const hooked = new Set(process.listeners("exit"));
    const server = startServer({
      externalShutdown: true,
      db,
      integrations,
      engine,
      requests: new Requests(),
      webDir: this.options.webDir && existsSync(this.options.webDir) ? this.options.webDir : dataDir,
      dataDir,
      port,
      messaging: { policy, grants, access, bindLimiter: new BindLimiter(), projects, tools, messenger, agentKey: () => agentKey },
      workingState,
      workClaims,
      workGuidelines,
      workstreams,
      workbenchKey: this.workbenchKey,
      instance: this.instance,
    });
    await once(server, "listening");
    this.exitHooks = process.listeners("exit").filter((l) => !hooked.has(l));
    // What main.ts does once at start: reconcile what the last run left unsettled, never resending.
    messenger.retryCleanup();
    messenger.follow();
    return {
      db,
      engine,
      integrations,
      projects,
      access,
      messenger,
      grants,
      tools,
      workingState,
      workClaims,
      workGuidelines,
      workstreams,
      turnChanges,
      server,
      port,
    };
  }
}

/** The owner: every write goes through a workbench route, and is counted. */
export class Owner {
  readonly actions: OwnerAction[] = [];
  phase: OwnerAction["phase"] = "setup";
  private readonly h: Harness;

  constructor(h: Harness) {
    this.h = h;
  }

  /** The owner's actions since the run began, by name, in order. */
  get runActions(): string[] {
    return this.actions.filter((a) => a.phase === "run").map((a) => a.action);
  }

  /** One owner write. A refusal throws: the owner in a rehearsal never guesses. */
  async act(action: string, method: "POST" | "PUT", path: string, body: unknown): Promise<any> {
    const r = await this.h.workbench(method, path, body);
    if (r.status !== 200) throw new Error(`The owner's ${action} was refused (HTTP ${r.status}): ${JSON.stringify(r.body).slice(0, 300)}`);
    this.actions.push({ phase: this.phase, action });
    return r.body;
  }

  async read(path: string): Promise<any> {
    const r = await this.h.workbench("GET", path);
    if (r.status !== 200) throw new Error(`GET ${path} answered HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
    return r.body;
  }

  private ws(action: string, kind: string, body: Record<string, unknown>) {
    return this.act(action, "POST", `/api/v1/working-state/${kind}`, body);
  }

  /** Registers the rehearsal's folder as a project and returns the project's id. */
  async registerProject(): Promise<string> {
    const r = await this.act("register-project", "POST", "/api/v1/messaging/projects", { action: "register", path: this.h.project });
    return r.root as string;
  }

  settings(project: string, settings: Record<string, unknown>) {
    return this.ws("settings", "projects", { project, ...settings });
  }

  async designate(project: string, session: string, role: string): Promise<string> {
    return (await this.ws(`designate-${role}`, "designations", { action: "designate", project, session, role })).result.designation;
  }

  createTasks(tasks: unknown[]) {
    return this.act("create-tasks", "POST", "/api/v1/working-state/tasks", { action: "import", file: { schema: "tasks/1", tasks } });
  }

  board(): Promise<any> {
    return this.read("/api/v1/working-state/board");
  }

  approveRequest(request: string) {
    return this.ws("approve-claim", "requests", { request, action: "approve" });
  }

  confirm(proposal: string) {
    return this.ws("confirm-completion", "proposals", { proposal, action: "confirm" });
  }

  offer(task: string, revision: number, session: string) {
    return this.ws("offer", "offers", { action: "offer", task, revision, session });
  }

  /** The owner's own words to a session, through the composer's route. They start a turn of that session. */
  say(session: string, text: string) {
    return this.act("message", "POST", `/api/sessions/${encodeURIComponent(session)}/reply`, { text });
  }
}
