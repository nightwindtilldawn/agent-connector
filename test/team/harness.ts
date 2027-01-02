// The rehearsal harness for Team (docs/adr/0007-team-coordination-loop.md, milestone M8): a real engine on a real
// ledger in a folder of its own, with test agents (test/team/agents.ts) in place of live ones.
//
// The engine's parts are src/compose.ts's own, the ones src/main.ts runs, with the billing gate around every delivery
// and reply. Three things differ, and only these:
//   - the agents are test agents, so no provider process is started and no request leaves this computer;
//   - what main.ts does on timers (reading logs, settling deliveries, housekeeping) runs when tick() is called;
//   - the clock is the test's: every Date in this process reads it, and it moves only when the harness moves it.
// The owner acts only through the workbench's own routes, with the workbench credential, and every such action is
// counted. Test agents act only through the relay client and the agent API.
import "./homes.ts";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { appBearer } from "../../app/engine.mjs";
import type { NeedsOwnerReason, TeamPlan, TeamRun, TeamRunRecord, TeamRunTask, TeamTaskView, TeamWake } from "../../src/api-types.ts";
import type { DeploymentsPage } from "../../src/deployment/page.ts";
import { Billing } from "../../src/billing.ts";
import { composeEngine, type EngineParts as ComposedParts, watchTurns } from "../../src/compose.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { Requests } from "../../src/requests.ts";
import { startServer } from "../../src/server.ts";
import { removeServerFile } from "../../src/server-file.ts";
import { ledgerOwners } from "../../src/session-hierarchy.ts";
import type { PlanCard } from "../../src/team-plans.ts";
import { ensureWorkbenchKey } from "../../src/workbench-auth.ts";
import { TestAgents, type TestAgentSpec } from "./agents.ts";
import { measuredEnd } from "./scenarios-evidence.ts";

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

/** One running engine: its parts, and what src/main.ts keeps beside them. */
export interface EngineParts extends ComposedParts {
  turns: ReturnType<typeof watchTurns>;
  server: Server;
  port: number;
}

/** A run as the owner's page is given it. */
export type ShownRun = TeamRun &
  Pick<TeamRunRecord, "autonomy" | "handoff"> & {
    tasks: TeamRunTask[];
    work: TeamTaskView[];
    leaderLacks: string[];
    planStalled: { session: string; at: number } | null;
  };

export interface OwnerAction {
  phase: "setup" | "run";
  action: string;
}

export interface HarnessOptions {
  /** The data folder. By default a new folder under the system's temporary folder, removed by close(). */
  dataDir?: string;
  /** Where the clock starts (default REHEARSAL_START). */
  start?: number;
  /**
   * How long an agent works on a file, on the rehearsal's clock (default WORK_MS). At no time at all, one worker does
   * three tasks in forty seconds and meets the engine's limit on task writes in a minute, which no real one would.
   */
  workMs?: number;
  /** Whether the workbench key is the data folder's own (so `npm run open` can sign a browser in) or one made for this run. */
  ownKey?: boolean;
  /** The port to serve on (default: one the system hands out). */
  port?: number;
  /** The built page's folder, for a harness someone looks at. Without one there is no website, only the API. */
  webDir?: string;
  /** Development coordination's outside, such as a simulated GitHub (test/development-rehearsal.ts). */
  development?: NonNullable<Parameters<typeof composeEngine>[0]["development"]>;
  /** The installation whose deployments the page shows. */
  deployments?: DeploymentsPage;
  /** Test agents beside the two every rehearsal has, such as one with headless sessions (TestAgentSpec.headless). */
  agents?: readonly TestAgentSpec[];
  /**
   * Behaviour that is built and off in every engine an owner starts (ComposeOptions.qualified): a rehearsal that tests
   * it says so here, and no other harness carries it.
   */
  qualified?: NonNullable<Parameters<typeof composeEngine>[0]["qualified"]>;
}

/** How long a test agent works on a file. */
export const WORK_MS = 60_000;

/** Whether the page is built in that folder, and what is said when it isn't. */
export const pageBuilt = (webDir: string) => existsSync(join(webDir, "index.html"));
export const NO_PAGE = "The page isn't built. Run npm run build:web first.";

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
  /** How many engines this rehearsal has started, for the record of a scenario (test/team/scenarios-evidence.ts). */
  private engines = 0;
  /**
   * Every request any engine of this rehearsal's was sent that isn't an agent's own (its relay's, under
   * /api/v1/agent/), by path, counted at the server itself. Each is a page's or the owner's: a stretch in which
   * nothing is added had no page connected.
   */
  readonly pageRequests: string[] = [];
  /** Whether the running engine's parts are out of a test's reach (handsOff). */
  private apart = false;
  private ticking = false;
  private clockHeld = true;
  private readonly steady: { mock: { restore: () => void } };

  private constructor(options: HarnessOptions) {
    this.options = options;
    if (options.webDir !== undefined && !pageBuilt(options.webDir)) throw new Error(NO_PAGE);
    this.ownsRoot = options.dataDir === undefined;
    if (options.dataDir) mkdirSync(options.dataDir, { recursive: true });
    this.root = realpathSync.native(options.dataDir ?? mkdtempSync(join(tmpdir(), "ac-team-")));
    this.dataDir = options.dataDir ? this.root : join(this.root, "data");
    this.project = join(this.root, "project");
    for (const dir of [this.dataDir, this.project]) mkdirSync(dir, { recursive: true });
    if (clockOwner) throw new Error("Another rehearsal harness is open in this process: close it first.");
    clockOwner = this;
    mock.timers.enable({ apis: ["Date"], now: options.start ?? REHEARSAL_START });
    // The clock nobody sets goes with it: apart, the engine would see this computer's clock set back.
    this.steady = mock.method(performance, "now", () => Date.now());
    this.workbenchKey = options.ownKey ? ensureWorkbenchKey(this.dataDir) : "7e577e577e577e577e577e577e577e577e577e577e577e57";
    this.instance = options.ownKey ? randomBytes(16).toString("hex") : "5eed5eed5eed5eed5eed5eed5eed5eed";
    this.agents = new TestAgents({
      logDir: join(this.root, "agent-logs"),
      dataDir: this.dataDir,
      now: () => Date.now(),
      advance: (ms) => this.advance(ms),
      workMs: options.workMs ?? WORK_MS,
      logged: () => this.read(),
    });
    this.agents.agent(STEADY).agent(ROUTED);
    for (const spec of options.agents ?? []) this.agents.agent(spec);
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

  /** The running engine's parts, for a test that reads its ledger. Throws while the engine is stopped, and inside handsOff(). */
  get parts(): EngineParts {
    if (this.apart) throw new Error("This part of the rehearsal is hands off: only the owner's routes and the agents' own tools may act.");
    return this.live;
  }

  private get live(): EngineParts {
    if (!this.current) throw new Error("The rehearsal's engine is stopped.");
    return this.current;
  }

  /**
   * Runs one part of a rehearsal with the engine's parts out of the test's reach. What happens in it is what the
   * owner did through the page's routes, what the agents did through their tools, and what the engine did by itself.
   */
  async handsOff<T>(run: () => Promise<T>): Promise<T> {
    this.apart = true;
    try {
      return await run();
    } finally {
      this.apart = false;
    }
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
    this.steady.mock.restore();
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
    this.engines++;
    // A new engine knows nothing of what the agents' relays reported to the last one: each reports again.
    await this.agents.heartbeat(true);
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
    // The server file stays, as it does after an engine that ended without a goodbye.
    parts.server.closeAllConnections();
    await new Promise<void>((r) => parts.server.close(() => r()));
    await parts.turns.turnChanges.settled().catch(() => {});
    await parts.teamBaselines.settled().catch(() => {});
    await parts.development.close();
    parts.db.close();
  }

  /**
   * Stops the engine, removes what the harness made, and gives the clock back. Then an error of a script, or of what a
   * test runs inside a turn, is thrown: the turn it was in ended as an agent's own error does, and the run went on.
   */
  async close() {
    measuredEnd(this.current?.db ?? null, this.engines, this.owner.runActions);
    await this.stop();
    this.releaseClock();
    // The folder of a harness someone named is theirs to keep: only this engine's own server file goes.
    if (!this.ownsRoot) removeServerFile(this.dataDir);
    if (this.ownsRoot) rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const [error] = this.agents.errors.splice(0);
    if (error) throw error;
  }

  /**
   * The engine reads what the agents' logs gained, and measures the turns that ended (main.ts does this every 2 s).
   * What that lets the engine do by itself for a run's tasks is waited for, not called: it starts it.
   */
  async read() {
    const parts = this.current;
    if (!parts) return;
    parts.engine.discover();
    parts.engine.poll();
    await parts.turns.turnChanges.settled();
    await parts.teamBaselines.settled();
    await parts.workClaims.teamSettled();
  }

  /** One pass of what src/main.ts runs on timers: logs read, deliveries settled, housekeeping. */
  async tick() {
    const parts = this.current;
    if (!parts || this.ticking) return;
    this.ticking = true;
    try {
      // The agents' relays report on timers of their own: what each open session's client holds is current evidence
      // for this pass, as it is for an engine whose clients are connected (src/messaging/readiness.ts).
      await this.agents.heartbeat();
      await this.read();
      parts.messenger.follow();
      await parts.messenger.followPulls();
      await parts.teamWakes.tick();
      await parts.sweep();
      await parts.turns.reconcile();
      await parts.workClaims.teamSettled();
    } catch (error) {
      // The engine was stopped inside this very pass (a fault of the test's): what was left of it went with it.
      if (this.current === parts) throw error;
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
    const { port } = this.live;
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
    return `http://127.0.0.1:${this.live.port}`;
  }

  /** As src/main.ts does it: the parts, the server, then the turns that are followed and what the last run left. */
  private async compose(): Promise<EngineParts> {
    const dataDir = this.dataDir;
    const agents = this.agents.transcriptAgents();
    const parts = composeEngine({
      ledger: join(dataDir, "ledger.db"),
      dataDir,
      agents,
      integrations: (db) => {
        const integrations = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, agents) });
        for (const integration of this.agents.integrations()) integrations.register(integration);
        return integrations;
      },
      // A wake-up waits while this computer is short of memory or disk space: a rehearsal's never is.
      freeMemoryMb: () => 64_000,
      freeDiskMb: () => 64_000,
      ...(this.options.development && { development: this.options.development }),
      ...(this.options.qualified && { qualified: this.options.qualified }),
    });
    const port = this.options.port ?? (await freePort());
    const server = startServer({
      ...parts,
      externalShutdown: true,
      requests: new Requests(),
      // Never a folder that holds something: the server hands out its files to anyone on this computer who asks.
      webDir: this.options.webDir ?? join(this.root, "no-page"),
      dataDir,
      port,
      workbenchKey: this.workbenchKey,
      instance: this.instance,
      ...(this.options.deployments && { deployments: this.options.deployments }),
    });
    server.on("request", (req) => {
      if (!req.url?.startsWith("/api/v1/agent/")) this.pageRequests.push(`${req.method} ${req.url}`);
    });
    await once(server, "listening");
    const turns = watchTurns(parts);
    // What main.ts does once at start: reconcile what the last run left unsettled, never resending.
    parts.messenger.retryCleanup();
    parts.messenger.follow();
    return { ...parts, turns, server, port };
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

  /** Confirms a proposal, for what the page showed with it where it is a run's task. */
  confirm(proposal: string, shown?: string) {
    return this.ws("confirm-completion", "proposals", { proposal, action: "confirm", shown });
  }

  offer(task: string, revision: number, session: string) {
    return this.ws("offer", "offers", { action: "offer", task, revision, session });
  }

  /**
   * Starts a run in the project: the owner's goal, and the designation that leads it. With `autonomy`, what the run
   * may do without asking is part of the same act (docs/team-autonomy.md).
   */
  async startRun(project: string, goal: string, leader: string, turnLimit?: number, autonomy?: Record<string, unknown>): Promise<TeamRun> {
    return (await this.ws("start-run", "runs", { action: "start", project, goal, leader, turnLimit, ...(autonomy && { autonomy }) })).result;
  }

  /** What a run is allowed without asking, and what was done under it. */
  autonomy(run: string): Promise<import("../../src/team-autonomy.ts").AutonomyView> {
    return this.read(`/api/v1/working-state/autonomy?run=${encodeURIComponent(run)}`);
  }

  /** Writes a run's policy as the next revision after the one the page showed, or withdraws that one. */
  async setAutonomy(run: string, revision: number, policy: Record<string, unknown>) {
    // What the page sends with it: whether the policy it showed stood (its own, not withdrawn, its time not passed).
    const shown = (await this.autonomy(run)).policy;
    const standing = !!shown && shown.withdrawnAt === null && shown.until > Date.now();
    return (await this.ws("set-autonomy", "autonomy", { action: "set", run, revision, standing, ...policy })).result;
  }

  async withdrawAutonomy(run: string, revision: number) {
    return (await this.ws("withdraw-autonomy", "autonomy", { action: "withdraw", run, revision })).result;
  }

  /** The project's runs, newest first, each with its tasks and where each stands with the engine (`work`). */
  async runs(project: string): Promise<ShownRun[]> {
    return (await this.runsPage(project)).runs;
  }

  /** The same with whether everything is paused: all the page is given. */
  runsPage(project: string): Promise<{ pausedAll: { paused: boolean; at: number }; runs: ShownRun[] }> {
    return this.read(`/api/v1/working-state/runs?project=${encodeURIComponent(project)}`);
  }

  /** A run's wake-ups, oldest first, each with its causes, its state and why it waits. */
  async wakes(run: string): Promise<TeamWake[]> {
    return (await this.read(`/api/v1/working-state/wakes?run=${encodeURIComponent(run)}`)).wakes.reverse();
  }

  /** Says of an uncertain wake-up that it is done with. */
  dismissWake(wake: string) {
    return this.ws("dismiss-wake", "wakes", { action: "dismiss", wake });
  }

  /** A run's plans, newest first, and the card of the one that waits for the owner, if one does. */
  plans(run: string): Promise<{ needsPlan: boolean; plans: TeamPlan[]; card: PlanCard | null }> {
    return this.read(`/api/v1/working-state/plans?run=${encodeURIComponent(run)}`);
  }

  /** Approves exactly the revision the owner was shown. */
  async approvePlan(shown: TeamPlan): Promise<TeamPlan> {
    return (await this.ws("approve-plan", "plans", { action: "approve", plan: shown.id, revision: shown.revision })).result;
  }

  /** The app's messaging policy: whether agents may message each other, and whether a first contact asks the owner. */
  messagingPolicy(change: Record<string, unknown>) {
    return this.act("messaging-policy", "PUT", "/api/v1/policy", change);
  }

  private run(action: string, body: Record<string, unknown>) {
    return this.ws(action, "runs", { action, ...body }).then((r) => r.result);
  }

  pauseRun(run: string) {
    return this.run("pause", { run });
  }

  resumeRun(run: string) {
    return this.run("resume", { run });
  }

  pauseAll() {
    return this.run("pause-all", {});
  }

  resumeAll() {
    return this.run("resume-all", {});
  }

  /**
   * Sets a run's turn limit. With `project`, as the owner's page does where workstreams run independently: it names
   * the limit and the version of the project's turns it was shown, which the engine requires there (ADR 0012).
   */
  async limitRun(run: string, turnLimit: number, project?: string) {
    if (!project) return this.run("limit", { run, turnLimit });
    const page: { turns: { revision: number }; runs: ShownRun[] } = await this.read(
      `/api/v1/working-state/runs?project=${encodeURIComponent(project)}&scoped=1`,
    );
    const shown = page.runs.find((r) => r.id === run);
    return this.run("limit", { run, turnLimit, seen: { limit: shown?.turnLimit, revision: page.turns.revision } });
  }

  /** Names another session to do a run's task. */
  setAgent(task: string, agent: string) {
    return this.run("set-agent", { task, agent });
  }

  /** Offers a run's task again, after what the page showed: the engine's one offer or its claim ended without completing it. */
  offerAgain(shown: TeamTaskView) {
    return this.run("offer-again", { task: shown.task, held: shown.listed?.id });
  }

  /** Clears one reason why a run's task needs the owner, as the page showed it. */
  clearMark(shown: TeamTaskView, reason: NeedsOwnerReason) {
    return this.run("clear-mark", { task: shown.task, mark: shown.mark, reason });
  }

  /** The messages that wait for the owner's approval. */
  held(): Promise<Array<{ id: string; reason: string; decisionKey: string }>> {
    return this.read("/api/v1/messages/held");
  }

  /** Lets a held message go, as the page showed it. */
  approveMessage({ id, decisionKey }: { id: string; decisionKey: string }) {
    return this.act("approve-message", "POST", `/api/v1/messages/${id}/approve`, { decisionKey });
  }

  /** The owner's own words to a session, through the composer's route. They start a turn of that session. */
  say(session: string, text: string) {
    return this.act("message", "POST", `/api/sessions/${encodeURIComponent(session)}/reply`, { text });
  }
}

/** A browser page signed in through the app's own pairing: an owner's page, and not the desktop app. */
export async function browserPage(h: Harness) {
  const bind = "b".repeat(64);
  const { body: link } = await h.workbench("POST", "/api/v1/workbench/pair-codes");
  const paired = await fetch(`${h.url}/api/v1/workbench/pair`, {
    method: "POST",
    headers: { origin: h.url, "content-type": "application/json" },
    body: JSON.stringify({ code: link.code, bind }),
  });
  if (paired.status !== 200) throw new Error(`The browser wasn't signed in: ${paired.status}`);
  const cookie = String(paired.headers.get("set-cookie")).split(";")[0];
  return async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await fetch(`${h.url}${path}`, {
      method,
      headers: { cookie, "x-workbench-bind": bind, origin: h.url, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
}

/** The engine's own log lines are not this test's output. */
export async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
  }
}

/** A harness for one test, closed whatever happens. */
export const rehearse = <T>(run: (h: Harness) => Promise<T>, options?: HarnessOptions) =>
  quietly(async () => {
    const h = await Harness.open(options);
    try {
      return await run(h);
    } finally {
      await h.close();
    }
  });
