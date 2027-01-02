// The workbench server: a JSON API, a stream that says when something changed,
// and the built page. Listens on this computer only (127.0.0.1).
//
// Safety: requests must name this server as their host (so a web page cannot
// reach it through a DNS trick). Every /api/ route needs its audience's own
// credential, the workbench's unless src/workbench-auth.ts says otherwise:
// reads and changes alike (docs/stage-7-design.md §7.11). The hook's key is in
// server.json; the workbench key never leaves the data folder and the app.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { LaunchRefusal, NativeStarts, nativeRoot } from "./native-start.ts";
import { attachWorkers } from "./team-worker-tools.ts";
import { ownerCommand } from "./team-worker-api.ts";
import { autonomyFor } from "./team-autonomy.ts";
import { readdirSync, statSync } from "node:fs";
import { publishServerFile, removeServerFile } from "./server-file.ts";
import { readFile } from "node:fs/promises";
import { extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { pluginInstalledAsync } from "./plugin-install.ts";
import { dshPatchPath, dshPluginView } from "./dsh-plugin-install.ts";
import type { Db } from "./db.ts";
import type { Engine } from "./engine.ts";
import { claudeProcesses, openGrokSessions, type ClaudeProcess } from "./live.ts";
import { conversationView, listSessions, presence, summary } from "./queries.ts";
import { type CoordinationView, DESKTOP_ONLY_NAMED, type SessionView, TEAM_UPDATES_SHOWN } from "./api-types.ts";
import { HELD_DECISION } from "./messaging/agent-api.ts";
import { agentUsage } from "./agent-usage.ts";
import { cursorAvailability, nativeBuildAvailability, type NativeBuildAvailability } from "./agents/grok-native-usage.ts";
import { parseEdges, stats } from "./stats.ts";
import type { Requests } from "./requests.ts";
import { parseClaudeRequest, type Decision } from "./agents/claude-requests.ts";
import { HOOK_AGENTS, hookStatus, installHook, removeHook, type HookAgent } from "./hooks-install.ts";
import { codexReviewerIsUser, parseCodexRequest } from "./agents/codex-requests.ts";
import { TranscriptWatch } from "./agents/claude-settled.ts";
import type { Integrations } from "./messaging/integration.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { SessionLauncher } from "./session-launcher.ts";
import { SessionProjects } from "./session-projects.ts";
import type { Quotas } from "./quotas.ts";
import type { Registry } from "./registry/registry.ts";
import { registryView } from "./registry/view.ts";
import { FxRates } from "./fx.ts";
import { antigravityDb } from "./agents/antigravity.ts";
import { Billing } from "./billing.ts";
import { desktopGrokQuotas, grokBotDir, grokBuildAllowance } from "./agents/grok-bot.ts";
import { appLink, openLink } from "./open-app.ts";
import { handleAgentApi, type AgentApiDeps } from "./messaging/agent-api.ts";
import type { PolicyStore } from "./messaging/policy.ts";
import { handleMessagingWorkbench } from "./messaging/workbench-api.ts";
import { turnChangesOf } from "./turn-changes.ts";
import { audienceOf, ensureWorkbenchKey, WorkbenchAuth } from "./workbench-auth.ts";
import { keyMatches } from "./secret-file.ts";
import { EnrollmentError, KnowledgeEnrollment } from "./knowledge/enrollment.ts";
import { OwnerCuration } from "./knowledge/curation.ts";
import { SessionRecords } from "./knowledge/session-records.ts";
import { memorySnapshot, projectMemoryGraph } from "./knowledge/viewer.ts";
import type { SessionMemory } from "./knowledge/session-memory.ts";
import { TaskError, WorkingState } from "./working-state.ts";
import type { TeamPlans } from "./team-plans.ts";
import { rulingFor } from "./team-review-rounds.ts";
import { agentsLeftBehind, leadingRefusal, sessionInLedger, type TeamRuns, withoutSessionsOf } from "./team-runs.ts";
import type { TeamWakes } from "./team-wakes.ts";
import { ClaimError, type WorkClaims } from "./working-claims.ts";
import { onlyVacant } from "./working-errors.ts";
import type { DeploymentsPage } from "./deployment/page.ts";
import { developmentApi } from "./development/api.ts";
import type { Development } from "./development/development.ts";
import type { Organizer } from "./organize.ts";
import { REPORT_HOURS } from "./team-report.ts";
import { GUIDELINES_SCHEMA, GuidelinesError, type WorkGuidelines } from "./working-guidelines.ts";
import { OperationError, Operations } from "./operations.ts";
import { WorkstreamError, type Workstreams } from "./workstreams.ts";
import type { ClaudeReadPilot } from "./knowledge/claude-read-pilot.ts";
import type { AccessSubject } from "./messaging/access.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};
const MAX_BODY = 4 * 1024 * 1024;

// What an answer passes through before it is sent, where its reader isn't told everything in it: set once for a
// request, at the one place that knows who asks, so no route of that kind answers past it.
const readers = new WeakMap<ServerResponse, (body: unknown) => unknown>();
// Requests whose body may name no stand-in: a browser's page shows one in place of a session, and may send it back.
const noStandIns = new WeakSet<IncomingMessage>();

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  const told = readers.get(res);
  res.end(JSON.stringify(told ? told(body) : body));
}

class RequestBodyError extends Error {
  readonly status: 400 | 413;

  constructor(status: 400 | 413, message: string) {
    super(message);
    this.status = status;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (size > MAX_BODY) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        chunks.length = 0;
        reject(new RequestBodyError(413, "Request body is too large."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        reject(new RequestBodyError(400, "Request body must be valid JSON."));
        return;
      }
      if (!isObject(body)) {
        reject(new RequestBodyError(400, "Request body must be a JSON object."));
        return;
      }
      if (noStandIns.has(req) && DESKTOP_ONLY_NAMED.test(JSON.stringify(body))) {
        reject(new RequestBodyError(400, "This names a session only the desktop app shows. Nothing changed. Make this change in the Agent Connector app."));
        return;
      }
      resolve(body);
    });
    req.on("error", reject);
  });
}

function isDecision(body: Record<string, unknown>): body is Record<string, unknown> & Decision {
  switch (body.kind) {
    case "allow":
    case "always":
      return true;
    case "deny":
    case "keep_planning":
      return body.message === undefined || typeof body.message === "string";
    case "approve_plan":
      return body.acceptEdits === undefined || typeof body.acceptEdits === "boolean";
    case "answer":
      return (
        isObject(body.answers) &&
        Object.values(body.answers).every(
          (answer) =>
            isObject(answer) &&
            (answer.selected === undefined || (Array.isArray(answer.selected) && answer.selected.every((option) => typeof option === "string"))) &&
            (answer.custom === undefined || typeof answer.custom === "string"),
        )
      );
    default:
      return false;
  }
}

/** Whether a run's leader is gone and its place is passing on, for the list of runs. Only a policy that stands hands a run on. */
function handedOn(autonomy: import("./team-autonomy.ts").TeamAutonomy, run: string, visible: (session: string) => boolean) {
  if (autonomy.brief(run)?.why !== null) return {};
  const { handoff } = autonomy.view(run);
  return handoff && visible(handoff.leader) ? { handoff: handoff.state } : {};
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export interface ServerOptions {
  /** Standalone desktop with no installed integrations. Grants no API permissions. */
  isolatedDesktop?: boolean;
  /** Available only on a disposable, in-memory qualification host. */
  claudeQualification?: import("./api-routes/workbench.ts").QualificationHost;
  boundServer?: ReturnType<typeof createServer>;
  /** The normal engine owns app disconnect and signals together so it can join native work. */
  externalShutdown?: boolean;
  /** A prebuilt controller for isolated hosts with their own ledger. */
  claudeReadPilot?: ClaudeReadPilot;
  sessionMemory?: SessionMemory;
  /** The sessions the owner can open from Settings, by integration (src/session-launcher.ts). */
  launchers?: SessionLauncher[];
  /** One reviewed release list for each installed native client. */
  nativeReleases?: readonly import("./native-releases.ts").NativeReleases[];
  /** The persistent read store takes ownership of its grants only after this engine binds its port. */
  startClaudeReads?: () => { billingBlocked?: boolean; claudeReadPilot: ClaudeReadPilot; memoryIntegration: NonNullable<AgentApiDeps["memoryIntegration"]> };
  db: Db;
  engine: Engine;
  requests: Requests;
  webDir: string;
  dataDir: string;
  port: number;
  /** The registry shared by the workbench and agent API for this engine run. */
  integrations: Integrations;
  /** Plan limits; without it the page shows none. */
  quotas?: Quotas;
  nativeUsage?: () => NativeBuildAvailability;
  cursorReading?: () => import("./api-types.ts").CursorReading | undefined;
  /** The Provider Capability Registry, for its read-only Settings page. */
  registry?: Registry;
  /** Shared Working State's records, and agents' claims on them (docs/working-state-claiming.md). */
  workingState?: WorkingState;
  workClaims?: WorkClaims;
  /** Team runs, their turn limit and the pauses (docs/team.md); without it, their routes are off. */
  teamRuns?: TeamRuns;
  teamWakes?: TeamWakes;
  /** A run's plans and the owner's decisions on them (docs/team.md); without it, their routes are off. */
  teamPlans?: TeamPlans;
  /** What the owner allowed a run without asking (docs/team-autonomy.md); without it, its routes are off. */
  teamAutonomy?: import("./team-autonomy.ts").TeamAutonomy;
  /** Who could lead a run (docs/team-autonomy.md, "Who can lead"); without it, its route is off. */
  teamLeadership?: import("./team-leadership.ts").TeamLeadership;
  /** Who a message from the Team page is for (docs/team-conversation.md); without it, a message that names a recipient is refused. */
  teamRecipients?: import("./team-recipient.ts").TeamRecipients;
  /** What the owner allowed a project's coordinator (ADR 0012); without it, its routes are off. */
  teamCoordination?: import("./team-coordination.ts").TeamCoordination;
  /** The owner's guidelines for each project (docs/working-state-teams.md §8); without it, their routes are off. */
  workGuidelines?: WorkGuidelines;
  /** The owner's workstreams and placements (docs/workbench-workstreams-and-board-transition.md); without it, their route is off. */
  workstreams?: Workstreams;
  /** Where a project's sessions are placed by themselves (docs/adr/0008-session-organization.md); without it, its route is off. */
  organizer?: Organizer;
  /** Sessions a command ran by itself (docs/team-headless-runs.md); without it, its route is off. */
  headless?: (project?: string | null, visible?: (session: string) => boolean) => import("./api-types.ts").HeadlessRuns;
  /** The consolidated report of a project's runs (docs/team-report.md); without it, its route is off. */
  report?: (project: string, hours?: number, reader?: import("./team-report.ts").ReportFor) => Promise<import("./api-types.ts").TeamReport>;
  /** The readiness check for leaving a run unattended (docs/team-overnight.md); without it, its route is off. */
  overnight?: (run: string, reader?: import("./team-overnight.ts").OvernightFor) => Promise<import("./api-types.ts").OvernightReadiness | null>;
  /** Branches, CI and integrations, and which versions ran (docs/adr/0010-development-coordination.md); without them, their routes are off. */
  development?: Development;
  deployments?: DeploymentsPage;

  /** Agent messaging (Stage 7): the agent API and the journal; without it, they're off. */
  messaging?: Omit<AgentApiDeps, "readBody" | "json" | "integrations"> & {
    resetAgentKey?: () => void;
    onAccessRevoked?: (subject: AccessSubject) => void;
    policy?: PolicyStore;
    /** Each open session's tool readiness now, for the owner (src/messaging/readiness.ts). */
    readinessView?: () => Promise<unknown>;
  };
  /** The workbench key; by default the one in the data folder (created when there's none). */
  workbenchKey?: string;
  /** This run's id (tests pass a known one; otherwise random). */
  instance?: string;
  /** Exchange rates for approximate summaries; by default the ECB's, kept in the data folder. */
  fx?: FxRates;
}

/** What each server this process published does on the way out. One hook runs them all, however many servers there were. */
const goodbyes: Array<() => void> = [];
function onExit(goodbye: () => void) {
  if (goodbyes.push(goodbye) > 1) return;
  process.on("exit", () => {
    for (const each of goodbyes) each();
  });
}

export function startServer({
  isolatedDesktop,
  claudeQualification,
  boundServer,
  nativeUsage = nativeBuildAvailability,
  cursorReading,
  externalShutdown = false,
  claudeReadPilot,
  sessionMemory,
  startClaudeReads,
  launchers = [],
  nativeReleases = [],
  db,
  engine,
  requests,
  webDir,
  dataDir,
  port,
  quotas,
  registry,
  messaging: messagingOptions,
  integrations,
  workingState = new WorkingState(db),
  workClaims,
  teamRuns,
  teamWakes,
  teamPlans,
  teamAutonomy,
  teamLeadership,
  teamRecipients,
  teamCoordination,
  workGuidelines,
  workstreams,
  organizer,
  headless,
  report,
  overnight,
  development,
  deployments,
  workbenchKey,
  instance = randomBytes(16).toString("hex"),
  fx = new FxRates(dataDir),
}: ServerOptions) {
  const messaging = messagingOptions && { ...messagingOptions, integrations };
  const billing = new Billing(db);
  const starts = new NativeStarts(integrations, billing, (project) => (messaging ? nativeRoot(messaging.projects, project) : null));
  for (const i of integrations.all()) i.workbench?.nativeStart?.restore?.(dataDir);
  const workers =
    messaging &&
    teamRuns &&
    teamWakes &&
    workClaims &&
    attachWorkers(
      db,
      teamRuns,
      teamWakes,
      workClaims,
      starts,
      messaging.tools,
      integrations,
      registry,
      () => engine.emit("change"),
      teamAutonomy && ((run) => teamAutonomy.standing(run)?.until ?? null),
    );
  // Headless sessions under a run's worker delegation are that same part's (docs/team-headless-sessions.md).
  if (workers && teamAutonomy) {
    teamAutonomy.headless = workers;
    teamAutonomy.delegations = workers;
  }
  let claudeBillingBlocked = false;
  const knowledge = new KnowledgeEnrollment(db);
  const curation = new OwnerCuration(db, knowledge);
  const sharedRecords = sessionMemory ? new SessionRecords(db, knowledge) : undefined;
  // An approval of a deployment is for a plan the engine finds on record itself.
  const operations = new Operations(db, Date.now, deployments?.vouch);
  // A task's project is a project's id, as the engine places sessions: the owner may name any folder inside it.
  const canonicalProject = (folder: string) => (folder.trim() && messaging?.projects.place(folder.trim())?.project?.id) || folder;
  const withCanonicalProject = (task: unknown) =>
    task && typeof task === "object" && typeof (task as { project?: unknown }).project === "string"
      ? { ...task, project: canonicalProject((task as { project: string }).project) }
      : task;
  const replyTarget = (key: string) => {
    const at = key.indexOf(":");
    if (at <= 0) return undefined;
    const replies = integrations.get(key.slice(0, at))?.replies;
    return replies && { replies, id: key.slice(at + 1) };
  };
  const desktopSession = (key: string) => integrations.get(key.split(":", 1)[0])?.workbench?.desktopOnly === true;
  const desktopOnlyAgents = () => integrations.all().flatMap((i) => (i.workbench?.desktopOnly === true ? [i.id] : []));
  // Whose sessions a browser isn't told of: an agent only the desktop app shows, and one the ledger has records of
  // that nothing accounts for now. An agent that was desktop-only and has been released, or hasn't been started
  // since the engine was, is the second kind: its records stay, and what it was is written down when it registers.
  const sessionKnown = sessionInLedger(db);
  const untoldInBrowser = () => ({
    agents: [...new Set([...desktopOnlyAgents(), ...agentsLeftBehind(db, (agent) => integrations.get(agent) !== undefined || engine.reads(agent))])],
    // Asked only where a sentence in an answer reads like such a session's key.
    known: sessionKnown,
  });
  // For one answer about working state: whether its reader is told of a session by name. The same agents as above,
  // so what an answer leaves out of a list while an agent is registered it leaves out once the agent is released.
  const toldOf = (desktopOwner: boolean): ((key: string) => boolean) => {
    if (desktopOwner) return () => true;
    const untold = new Set(untoldInBrowser().agents);
    return (key) => !untold.has(key.split(":", 1)[0]);
  };
  const reachableKeys = () => {
    const out = new Set<string>();
    for (const { id, replies } of integrations.all()) {
      for (const session of replies?.checkedIn?.() ?? []) out.add(id + ":" + session);
    }
    return out;
  };
  // The workbench's credential, and the hook's: separate, so a hook (run inside every agent) holds no workbench power.
  // `instance`, this run's id: public (server.json, /api/v1/engine), random, never repeated; the app's bearer is bound to it.
  const auth = new WorkbenchAuth({ key: workbenchKey ?? ensureWorkbenchKey(dataDir), port, instance, dataDir });
  const hookKey = randomBytes(24).toString("hex");
  // Which running sessions the workbench can stop: asked of each agent's integration, never decided here.
  const withStops = (sessions: SessionView[]) =>
    sessions.map((s) => {
      if (s.state !== "running") return s;
      const at = s.key.indexOf(":");
      const interrupt = messaging?.integrations.get(s.key.slice(0, at))?.interrupt;
      return interrupt?.availability(s.key.slice(at + 1)).ok ? { ...s, canStop: true } : s;
    });
  // Where the page shows each session: the project its folder is in. For display only (src/session-projects.ts).
  const shownIn = messaging && new SessionProjects(messaging.projects);
  const withProjects = (sessions: SessionView[]): SessionView[] => shownIn?.of(sessions) ?? sessions;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  let live: Map<string, ClaudeProcess> = claudeProcesses();
  if (organizer) organizer.presence = (s) => presence(integrations, s, live, requests.waitingSessions(), reachable);
  const streams = new Set<ServerResponse>();
  const availableLaunchers = () => {
    return [...launchers, ...nativeReleases.flatMap((r) => r.active() ?? [])];
  };
  const releaseOf = (launcher: SessionLauncher) => nativeReleases.find((r) => r.active() === launcher);
  const notify = () => {
    for (const res of streams) res.write(`event: change\ndata: ${Date.now()}\n\n`);
  };
  // Only the desktop viewer needs to invalidate pending projections. Keep
  // generic traffic on the existing channel without exposing memory activity
  // to paired browsers or introducing another event stream.
  const desktopStreams = new WeakSet<ServerResponse>();
  const memoryChanged = () => {
    for (const res of streams) if (desktopStreams.has(res)) res.write("event: memory\ndata: changed\n\n");
    notify();
  };
  engine.on("change", notify);
  requests.on("change", notify);
  // Typed lifecycle events (message-event/1) for subscribers that react to them; existing views keep `change`.
  const domainEvent = (event: unknown) => {
    const data = JSON.stringify(event);
    for (const res of streams) res.write(`event: domain\ndata: ${data}\n\n`);
    notify();
  };
  for (const name of ["message", "exchange", "policy"]) messaging?.messenger.on(name, domainEvent);
  quotas?.on("change", notify);
  // Grok Bot's cache is read directly, not by the engine: say when it changes.
  function cacheSignature() {
    let sig = "";
    try {
      const dir = grokBotDir();
      for (const name of readdirSync(dir).sort()) {
        const st = statSync(join(dir, name));
        sig += `${name}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs};`;
      }
    } catch {} // no Grok Bot here, or a file being rewritten
    for (const file of [antigravityDb(), antigravityDb() + "-wal"]) {
      try {
        const st = statSync(file);
        sig += `${file}:${st.size}:${st.mtimeMs};`;
      } catch {} // Antigravity or its WAL may be absent.
    }
    return sig;
  }
  // Establish the baseline before the first desktop read. A rewrite before
  // the first timer tick must invalidate the UI just like any later change.
  let botSig = cacheSignature();
  const cacheWatch = setInterval(() => {
    const sig = cacheSignature();
    if (sig !== botSig) {
      botSig = sig;
      notify();
    }
  }, 3000).unref();

  // A request answered in Claude Code's terminal leaves its card here unless
  // the transcript says so: Claude Code doesn't stop the hook.
  const watch = new TranscriptWatch();
  setInterval(() => {
    for (const r of requests.waiting()) {
      // Codex is not read this way: its log may show a call's interim output, or
      // the turn ending, while its approval still waits (a script that yields
      // after 30 s). An answer given in Codex ends the hook, which takes the card.
      if (r.agent !== "claude" || !r.transcriptPath) continue;
      if (watch.answered(r.id, r.transcriptPath, r.toolName, r.input, r.createdAt)) {
        console.log(`[requests] answered in the terminal: ${r.toolName} "${r.summary.slice(0, 60)}"`);
        watch.forget(r.id);
        requests.settle(r.id);
      }
    }
  }, 1500).unref();

  // Live states change without a transcript changing (a session closes, waits).
  // So does whether a session can take replies.
  let liveSig = "";
  let reachable = reachableKeys();
  let ticks = 0;
  setInterval(() => {
    live = claudeProcesses();
    reachable = reachableKeys();
    if (ticks++ % 150 === 0) for (const integration of integrations.all()) integration.replies?.tidy?.(); // every 5 minutes
    const sig = JSON.stringify([[...live.values()].map((p) => [p.sessionId, p.status]).sort(), [...reachable].sort(), [...openGrokSessions()].sort()]);
    // Renew the Workbench's two-minute signal during a long tool call even if the transcript stays quiet.
    const refreshBusy = ticks % 30 === 0 && [...live.values()].some((p) => p.status === "running");
    if (sig !== liveSig || refreshBusy) {
      liveSig = sig;
      notify();
    }
  }, 2000).unref();

  // Project only the desktop's validated reading. Keep the catalog and account identity
  // private, and leave the quota service's billing, registry and history inputs untouched.
  function displayQuotas(desktop: boolean) {
    const list = quotas?.list() ?? [];
    if (!desktop) return list;
    let view: import("./api-types.ts").NativeReleaseView | undefined;
    try {
      view = nativeReleases.find((r) => r.legacy)?.view();
    } catch {
      // A broken optional catalog must not hide other providers' limits.
    }
    return desktopGrokQuotas(list, view);
  }

  const server = boundServer ?? createServer();
  server.once("close", () => clearInterval(cacheWatch));
  server.on("request", async (req, res) => {
    if (!hosts.has(req.headers.host ?? "")) return json(res, 403, { error: "unknown host" });
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    let desktopOwner = false;
    const method = req.method ?? "GET";
    try {
      if (path.startsWith("/api/")) {
        const audience = audienceOf(method, path);
        // Relays use the agent API with their own key and grants; it never accepts the workbench's credentials.
        if (audience === "agent") {
          if (messaging && (await handleAgentApi(req, res, path, method, { ...messaging, readBody, json }))) return;
          return json(res, 404, { error: "not found" });
        }
        if (audience === "hook" && !keyMatches(req.headers["x-hook-key"] as string | undefined, hookKey)) {
          return json(res, 403, { error: "missing or wrong hook key" });
        }
        // Asking the owner to authorize an operation, and recording its steps. These routes can't decide anything.
        if (audience === "hook" && path.startsWith("/api/v1/operations/requests")) {
          const [, , , , , id, action] = path.split("/");
          const secret = req.headers["x-operation-secret"];
          const body = (await readBody(req)) ?? {};
          try {
            const result =
              id === undefined
                ? operations.request(body.operation, body.scope, body.secretHash)
                : action === "view"
                  ? operations.own(id, secret)
                  : action === "step"
                    ? operations.step(id, secret, body.use, body.step)
                    : operations.end(id, secret);
            if (action !== "view") notify();
            return json(res, 200, result);
          } catch (error) {
            if (error instanceof OperationError) return json(res, 409, { error: error.message, code: error.code });
            throw error;
          }
        }
        if (audience === "public") {
          // Which engine answers here (the app checks it's the one server.json names). Nothing secret.
          if (path === "/api/v1/engine") return json(res, 200, { name: "agent-connector", pid: process.pid, instance });
          // A browser opened with a pairing link trades the code, once, for its session.
          if (path === "/api/v1/workbench/pair") {
            if (!auth.ownOrigin(req.headers.origin as string | undefined)) return json(res, 403, { error: "pair from the workbench page" });
            const { code, bind } = await readBody(req);
            const session = auth.redeemPairCode(code, bind);
            if (!session)
              return json(res, 403, { error: "This sign-in link has expired or was already used. Open the workbench from the Agent Connector app again." });
            res.setHeader("set-cookie", auth.cookie(session));
            console.log("[workbench] a browser signed in");
            return json(res, 200, { ok: true });
          }
        }
        if (audience === "workbench") {
          const checked = auth.check(req, path === "/api/stream" ? url.searchParams.get("bind") : null);
          if (!checked.ok) return json(res, checked.status, { error: checked.error, signIn: checked.status === 401 });
          desktopOwner = checked.via === "app";
          // A browser is told of no session only the desktop app shows, in the list of sessions and in every answer
          // about working state: who leads, works on, reviews, proposed, was woken or wrote an update is named by a
          // stand-in, in a read and in what an action answers, in a field and inside a sentence. What it sends back
          // there with a stand-in in it is refused: a stand-in is no session, and nothing is stored under one. The
          // two go together: no route rewrites what it answers without refusing the same back. Other routes are as
          // they were before working state named sessions (the list of sessions aside): the workstreams' own pages,
          // the messages and the stream.
          if (!desktopOwner && path.startsWith("/api/v1/working-state/")) {
            readers.set(res, (body) => withoutSessionsOf(body, untoldInBrowser()));
            noStandIns.add(req);
          }
          if (checked.renew) res.setHeader("set-cookie", auth.cookie(checked.renew));
          // Pairing codes come only from the key's holder (the app, npm run open): a page session can't mint more.
          if (method === "POST" && path === "/api/v1/workbench/pair-codes") {
            if (checked.via !== "app") return json(res, 403, { error: "only the Agent Connector app can open a browser" });
            return json(res, 200, auth.issuePairCode());
          }
          if (method === "GET" && path === "/api/v1/workbench/session") return json(res, 200, { signedIn: true, via: checked.via });
          if (path === "/api/v1/workbench/claude-agent") {
            if (!desktopOwner || !claudeQualification || db.location() !== null)
              return method === "GET" ? json(res, 200, { available: false }) : json(res, 403, { error: "Offline desktop preview required." });
            try {
              if (method === "POST") claudeQualification.change(await readBody(req));
              else if (method !== "GET") return json(res, 405, { error: "Unsupported method." });
              return json(res, 200, claudeQualification.view());
            } catch {
              return json(res, 409, { error: "This action is unavailable. Refresh the Claude Agent session." });
            }
          }
          if (workers && method === "POST" && path === "/api/v1/workbench/team-workers") {
            if (!desktopOwner) return json(res, 403, { error: "Manage worker delegations in the Agent Connector desktop app." });
            const input = ownerCommand(await readBody(req));
            if (!input) return json(res, 400, { error: "Check worker options and limits." });
            try {
              return json(res, 200, await workers.owner(input));
            } catch {
              return json(res, 409, { error: "The grant, task or worker is unavailable. Refresh the run and review permissions and model settings." });
            }
          }
          if (method === "POST" && path === "/api/v1/workbench/native-sessions") {
            if (!desktopOwner) return json(res, 403, { error: "Create native sessions in the Agent Connector desktop app." });
            const b = await readBody(req);
            if (b?.action === "preview" && typeof b.project === "string") {
              const preview = starts.preview(b.project);
              return json(res, preview.error ? 409 : 200, preview);
            }
            if (b?.action === "models" && typeof b.token === "string" && typeof b.id === "string") {
              try {
                return json(res, 200, { models: await starts.models(b.token, b.id) });
              } catch (error) {
                return json(res, 409, { error: (error as Error).message });
              }
            }
            if (b?.action === "review" && typeof b.token === "string" && typeof b.id === "string" && typeof b.model === "string") {
              try {
                return json(res, 200, await starts.review(b.token, b.id, b.model));
              } catch (error) {
                return json(res, 409, { error: (error as Error).message });
              }
            }
            if (
              b?.action !== "create" ||
              typeof b.token !== "string" ||
              typeof b.id !== "string" ||
              typeof b.name !== "string" ||
              (b.model !== undefined && typeof b.model !== "string") ||
              (b.review !== undefined && typeof b.review !== "string")
            )
              return json(res, 400, { error: "Select a project, provider and session name." });
            try {
              const result = await starts.open(b.token, b.id, b.name, b.model, b.review);
              notify();
              return json(res, 200, result);
            } catch (error) {
              return json(res, 409, { error: (error as Error).message, ...(error instanceof LaunchRefusal && { code: "not-started" }) });
            }
          }
          if (method === "GET" && path === "/api/v1/workbench/launchers") {
            const views = launchers.filter((l) => desktopOwner || !l.profile).map((l) => l.view(desktopOwner));
            for (const releases of desktopOwner ? nativeReleases : []) {
              const installed = releases.active();
              if (installed) views.push({ ...installed.view(true), native: releases.status() });
            }
            if (!desktopOwner || !nativeReleases.length) return json(res, 200, { launchers: views });
            const releaseLists = nativeReleases.map((r) => {
              const view = r.view();
              // Only the desktop's Grok Build catalog receives a display-only
              // reading. The launcher can retain its view between requests.
              const weeklyAllowance = r.legacy && grokBuildAllowance(view);
              return weeklyAllowance ? { ...view, weeklyAllowance } : view;
            });
            // A page open during an engine upgrade still expects one object in releases.
            const releases = releaseLists[nativeReleases.findIndex((r) => r.legacy)];
            return json(res, 200, { launchers: views, releaseLists, releases });
          }
          if (method === "POST" && path === "/api/v1/workbench/launchers/release") {
            if (!desktopOwner) return json(res, 403, { error: "Select a native release in the desktop app." });
            if (!nativeReleases.length) return json(res, 404, { error: "Native releases unavailable." });
            try {
              const input = await readBody(req);
              // A revision is random and belongs to one list. An unknown one is stale.
              const releases = nativeReleases.find((r) => r.revision() === input?.revision);
              if (!releases) throw Error();
              await releases.change(input);
              return json(res, 200, { ok: true });
            } catch {
              return json(res, 409, { error: "Could not update the release. Refresh and check qualification or retry removal." });
            } finally {
              notify();
            }
          }
          if (method === "POST" && path === "/api/v1/workbench/launchers/models") {
            if (!desktopOwner) return json(res, 403, { error: "Check account models in the desktop app." });
            const input = await readBody(req);
            const releases = nativeReleases.find((r) => r.revision() === input?.revision);
            if (!releases?.listModels) return json(res, 409, { error: "Refresh agent status and choose a reviewed setup." });
            try {
              return json(res, 200, { models: await releases.listModels(input) });
            } catch {
              return json(res, 409, { error: "Couldn’t load account models. Check the installation and sign-in, then refresh agent status." });
            }
          }
          if (method === "POST" && path === "/api/v1/workbench/launchers/startup") {
            if (!desktopOwner) return json(res, 403, { error: "Only the desktop owner can change session startup." });
            const input = await readBody(req);
            const releases = nativeReleases.find((r) => r.revision() === input?.revision);
            if (!releases?.startupDecision) return json(res, 409, { error: "Refresh the selected release." });
            try {
              releases.startupDecision(input);
              return json(res, 200, { ok: true });
            } catch {
              return json(res, 409, { error: "Startup was not confirmed. Refresh and check the release, billing and trust." });
            } finally {
              notify();
            }
          }
          if (method === "POST" && path === "/api/v1/workbench/launchers/profile") {
            if (!desktopOwner) return json(res, 403, { error: "Only the desktop owner can change execution profiles." });
            const { id, decision } = (await readBody(req)) ?? {};
            const launcher = availableLaunchers().find((l) => l.info.id === id);
            if (!launcher?.profile) return json(res, 404, { error: "Unknown execution profile." });
            const releases = releaseOf(launcher);
            if (releases && !(isObject(decision) && decision.accept === false) && !releases.status()?.current)
              return json(res, 409, { error: "The selected release is no longer qualified." });
            try {
              const withdrawing = isObject(decision) && decision.accept === false && launcher.profile?.view(true).revision === decision.revision;
              // Revoke the live lease first, even when the saved decision cannot be cleared or audited.
              const changed = launcher.decide(decision);
              try {
                if (withdrawing) releases?.forgetStartup?.();
              } finally {
                await changed;
              }
              return json(res, 200, { ok: true });
            } catch (error) {
              return json(res, 409, { error: (error as Error).message });
            } finally {
              notify();
            }
          }
          if (method === "POST" && path === "/api/v1/workbench/launchers/limits") {
            if (!desktopOwner) return json(res, 403, { error: "Change session limits in the desktop app." });
            const { id, limits } = await readBody(req);
            const launcher = availableLaunchers().find((l) => l.info.id === id);
            if (!launcher) return json(res, 404, { error: "Unknown launcher." });
            const error = launcher.setLimits(limits);
            if (!error) releaseOf(launcher)?.forgetStartup?.();
            if (error) return json(res, 400, { error });
            new AuditLog(db).record({ kind: "user" }, "session-limits", launcher.info.id, "updated", JSON.stringify(limits));
            notify();
            return json(res, 200, { ok: true });
          }
          if (path === "/api/v1/billing") {
            // Discover owner launchers before any potentially billable bootstrap.
            // Never hand these descriptors to Messenger or native queue discovery.
            const targets = () => [
              ...integrations.all(),
              ...availableLaunchers().flatMap(({ info, billing }) => (billing ? [{ id: info.id, name: info.name, billing }] : [])),
            ];
            if (method === "POST") {
              if (checked.via !== "app") {
                billing.refuseBrowserChange();
                return json(res, 403, { error: "Only the desktop owner can change billing settings." });
              }
              const error = billing.change({ kind: "user" }, await readBody(req), targets());
              if (error) return json(res, 409, { error });
              notify();
            } else if (method !== "GET") return json(res, 405, { error: "Unsupported method." });
            return json(res, 200, billing.view(targets(), quotas?.list(), checked.via === "app"));
          }
          if (path === "/api/v1/knowledge/claude-task") {
            if (!claudeReadPilot) return method === "GET" ? json(res, 200, { available: false }) : json(res, 403, { error: "Claude memory is disabled." });
            try {
              if (method === "GET")
                return json(res, 200, {
                  ...claudeReadPilot.view(url.searchParams.get("enrollment"), url.searchParams.getAll("item")),
                  ...(claudeBillingBlocked && { billingBlocked: true }),
                });
              if (method === "POST") {
                const body = await readBody(req);
                if (body.action === "run") {
                  if (claudeBillingBlocked) return json(res, 403, { error: billing.refuse("claude", "task") });
                  const disconnected = new AbortController();
                  const onClose = () => disconnected.abort();
                  res.once("close", onClose);
                  try {
                    if (res.destroyed) return;
                    const answer = await claudeReadPilot.run(body, disconnected.signal, memoryChanged);
                    return json(res, 200, answer);
                  } finally {
                    res.off("close", onClose);
                  }
                }
                claudeReadPilot.change(body);
                memoryChanged();
                return json(res, 200, { ok: true });
              }
              return json(res, 405, { error: "Unsupported method." });
            } catch {
              // Process and provider errors can include prompts, paths and authentication details.
              return json(res, 409, { error: "Claude memory is unavailable. Refresh the task settings." });
            }
          }
          // Agent access, projects, directions and pairs: the workbench's only (milestone 2).
          if (path === "/api/v1/knowledge/session-memory" && method === "POST" && sessionMemory) {
            try {
              const body = await readBody(req);
              const view = sessionMemory.owner(body);
              if (body.action !== "list" && body.action !== "inspect") memoryChanged();
              return json(res, 200, view);
            } catch (error) {
              if (error instanceof EnrollmentError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          if (path === "/api/v1/knowledge/viewer") {
            if (!desktopOwner) return json(res, 403, { error: "Open the memory viewer in the desktop app." });
            if (method !== "GET") return json(res, 405, { error: "Read only." });
            try {
              if (url.searchParams.get("scope") === "graph")
                return json(res, 200, projectMemoryGraph(url.searchParams.get("enrollment") ?? "", curation, sharedRecords));
              return json(res, 200, memorySnapshot(url.searchParams, curation, sharedRecords));
            } catch (error) {
              if (error instanceof EnrollmentError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          if (path === "/api/v1/knowledge/enrollment") {
            if (method === "GET") return json(res, 200, knowledge.view());
            if (method === "POST") {
              const body = await readBody(req);
              try {
                const result = knowledge.change(body);
                claudeReadPilot?.refreshScope();
                memoryChanged();
                return json(res, 200, result);
              } catch (error) {
                if (error instanceof EnrollmentError) return json(res, 409, { error: error.message });
                throw error;
              }
            }
          }
          if (path === "/api/v1/knowledge/search" && method === "POST") {
            try {
              return json(res, 200, curation.search(await readBody(req)));
            } catch (error) {
              if (error instanceof EnrollmentError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          if (path === "/api/v1/knowledge/records") {
            try {
              if (method === "GET")
                return json(res, 200, curation.read(url.searchParams.get("enrollment") ?? "", url.searchParams.get("item"), url.searchParams.get("before")));
              if (method === "POST") {
                const { sharedSourceChanged } = curation.change(await readBody(req));
                if (sharedSourceChanged) claudeReadPilot?.close();
                memoryChanged();
                return json(res, 200, { ok: true });
              }
            } catch (error) {
              if (error instanceof EnrollmentError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          // Unverified agent observations: owner review only. Dismissal changes no source or verification state.
          if (path === "/api/v1/knowledge/candidates") {
            try {
              if (method === "GET") return json(res, 200, curation.candidates(url.searchParams.get("enrollment") ?? "", url.searchParams.get("before")));
              if (method === "POST") {
                const body = await readBody(req);
                if (body?.action !== "dismiss") return json(res, 400, { error: "Unsupported observation action." });
                curation.dismissCandidate(body);
                memoryChanged();
                return json(res, 200, { ok: true });
              }
            } catch (error) {
              if (error instanceof EnrollmentError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          // The owner's authorization of operations (docs/operation-authorization.md). A browser's sign-in comes from a
          // command an agent could run, so only the desktop app may approve. Declining and revoking only ever take away.
          if (path === "/api/v1/operations" && method === "GET") return json(res, 200, operations.board(checked.via === "app"));
          if (path === "/api/v1/operations/decisions" && method === "POST") {
            const body = (await readBody(req)) ?? {};
            const { action } = body;
            if (action !== "approve" && action !== "decline" && action !== "revoke") return json(res, 400, { error: "Unsupported action." });
            const shown = { request: body.request, operation: body.operation, digest: body.digest };
            try {
              if (action === "approve" && checked.via !== "app") operations.refuseApproval(shown);
              const result = action === "revoke" ? operations.revoke(shown) : operations.decideRequest(shown, action === "approve");
              notify();
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof OperationError) return json(res, 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // Development coordination, and deployments (docs/adr/0010-development-coordination.md).
          if (path.startsWith("/api/v1/development") || path.startsWith("/api/v1/deployments")) {
            const asked = { method, path, query: url.searchParams, body: () => readBody(req), desktop: checked.via === "app" };
            const answer = await developmentApi({ development, deployments, projects: messaging?.projects }, asked);
            if (answer?.changed) notify();
            return json(res, answer?.status ?? 404, answer?.body ?? { error: "not found" });
          }
          // Shared Working State: task records only the owner writes, and their board. A record authorizes nothing.
          if (path === "/api/v1/working-state/board" && method === "GET")
            return json(res, 200, workClaims ? workClaims.board(url.searchParams.get("context") === "workbench") : workingState.board());
          // The owner's decisions on agents' claim requests, claims and completion proposals, each project's setting, and
          // the sessions designated in a project.
          if (workClaims && method === "POST" && /^\/api\/v1\/working-state\/(requests|claims|proposals|projects|designations|offers)$/.test(path)) {
            try {
              const body = await readBody(req);
              let result: unknown;
              if (path.endsWith("/requests")) {
                if (body?.action !== "approve" && body?.action !== "decline") return json(res, 400, { error: "Unsupported request action." });
                result = await workClaims.decideRequest(body.request, body.action === "approve");
              } else if (path.endsWith("/claims")) {
                if (body?.action !== "revoke") return json(res, 400, { error: "Unsupported claim action." });
                result = await workClaims.ownerRevokes(body.claim);
              } else if (path.endsWith("/proposals")) {
                if (body?.action !== "confirm" && body?.action !== "decline") return json(res, 400, { error: "Unsupported proposal action." });
                // For a run's task what changed is read first: the owner confirms nothing that they weren't shown.
                result =
                  body.action === "confirm" ? await workClaims.confirmProposal(body.proposal, body.shown) : workClaims.decideProposal(body.proposal, false);
              } else if (path.endsWith("/designations")) {
                // The exact project id from the board, as for a setting; the session and role are checked by the decision.
                if (body?.action === "scope-preview") result = workClaims.previewScope(body.request as import("./api-types.ts").ScopeRequest);
                else if (body?.action === "scope-apply") result = await workClaims.applyScope(body.token);
                // With a run, the session also becomes that run's leader, or nothing changes. With `vacant`, nobody is
                // replaced: the page showed the role as nobody's, and one who got it meanwhile keeps it.
                else if (body?.action === "designate" && !("scope" in body))
                  result = await workClaims.designate(
                    body.project,
                    body.session,
                    body.role,
                    undefined,
                    "run" in body ? { id: body.run } : undefined,
                    undefined,
                    body.vacant ? ({ replaced }) => onlyVacant(replaced) : undefined,
                  );
                else if (body?.action === "remove") result = workClaims.removeDesignation(body.designation);
                else return json(res, 400, { error: "Unsupported designation action." });
              } else if (path.endsWith("/offers")) {
                // The owner's own offer of a Ready task, at the revision the board showed; the owner's word on a held
                // offer a leader made; or the withdrawal of any open offer. An offer authorizes nothing.
                if (body?.action === "offer") result = await workClaims.offer(body.task, body.revision, body.session);
                else if (body?.action === "approve" || body?.action === "decline") result = await workClaims.decideOffer(body.offer, body.action === "approve");
                else if (body?.action === "withdraw") result = await workClaims.ownerWithdraws(body.offer);
                else return json(res, 400, { error: "Unsupported offer action." });
              } else {
                // The exact project id the owner chose on the board: never resolved again, which could pick another project.
                result = workClaims.setSettings(body?.project, {
                  mode: body?.mode,
                  acceptance: body?.acceptance,
                  offers: body?.offers,
                  reviewSeparation: body?.reviewSeparation,
                  reviewTrust: body?.reviewTrust,
                  team: body?.team,
                  shown: { mode: body?.expectedMode, team: body?.expectedTeam, claims: body?.expectedClaims },
                  expectedRuns: body?.expectedRuns,
                  organize: body?.organize,
                  limits: body?.limits,
                });
              }
              notify();
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof ClaimError || error instanceof TaskError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          // Team runs (docs/team.md): the owner starts, pauses, resumes and stops a project's run, sets its turn limit
          // and its leader, and pauses or resumes every delivery agents start. Only the owner's page calls these: no
          // agent tool reads or changes a run.
          if (teamRuns && path === "/api/v1/working-state/runs" && method === "GET") {
            const project = url.searchParams.get("project");
            const execution = project ? teamRuns.execution(project) : undefined;
            const scoped = url.searchParams.get("scoped") === "1";
            if (!scoped && execution?.mode === "workstreams")
              return json(res, 409, { error: "Update the Team page to see this project's independent workstreams." });
            const includeHistory = scoped && !!execution?.revision;
            const visible = toldOf(desktopOwner);
            const answer = {
              ...(scoped && execution && { execution }),
              // What the project's open runs may use together, and the version of that: a limit edit or a move names
              // the version the page showed, so one opened before another change is never applied after it.
              ...(scoped && project && { turns: { revision: teamRuns.turnsRevision(project), authorized: teamRuns.turnsAuthorized(project) } }),
              pausedAll: teamRuns.pausedAll(),
              planless: teamRuns.planlessAgents(),
              // `work`: where each task stands with the engine, why the owner is shown it, and what they can do.
              runs: teamRuns.list(project, includeHistory ? -1 : undefined).map((run) => ({
                ...run,
                ...(includeHistory && { latestPlan: teamPlans?.latestPlan(run.id) ?? null }),
                ...teamRuns.record(run.id),
                // How what it may do without asking stands: the numbers alone, by the policy's own reading.
                ...(teamAutonomy && { autonomy: teamAutonomy.brief(run.id), ...handedOn(teamAutonomy, run.id, visible) }),
                tasks: teamRuns.tasks(run.id),
                work: (workClaims?.runTasks(run.id) ?? []).map((task) => rulingFor(task, visible)),
                leaderLacks: teamRuns.leaderLacks(run.id),
                planBlocked: teamRuns.planBlocked(run.id),
                planStalled: workClaims?.planStalled(run.id) ?? null,
              })),
            };
            // For a browser, who leads, works on and reviews a task is named by a stand-in where it is a session only
            // the desktop app shows: every working-state answer is put that way where it is sent (`readers`).
            return json(res, 200, answer);
          }
          // A project's sessions and where each is shown (src/organize.ts), whether or not they are in a run; and the owner's
          // word on what waits or was placed. Placing by hand stays with the workstreams.
          if (organizer && path === "/api/v1/working-state/organization" && method === "GET") {
            const project = url.searchParams.get("project");
            const visible = toldOf(desktopOwner);
            return json(res, 200, project ? organizer.view(project, visible) : organizer.places(visible));
          }
          // Sessions a command ran by itself, such as a review from a script: where each belongs and how it ended. A read.
          if (headless && path === "/api/v1/working-state/headless" && method === "GET") {
            const project = url.searchParams.get("project");
            const visible = toldOf(desktopOwner);
            const runs = headless(project ?? undefined, visible);
            return json(res, 200, { ...runs, runs: runs.runs.filter((r) => visible(r.session)) });
          }
          // What a project's runs did over the last hours, across its workstreams, with what waits for the owner first. A read.
          if (report && path === "/api/v1/working-state/report" && method === "GET") {
            const project = url.searchParams.get("project");
            const hours = Number(url.searchParams.get("hours") ?? REPORT_HOURS.default);
            if (!project) return json(res, 400, { error: "Name a project." });
            if (!Number.isSafeInteger(hours) || hours < REPORT_HOURS.min || hours > REPORT_HOURS.max)
              return json(res, 400, { error: `The hours are a whole number from ${REPORT_HOURS.min} to ${REPORT_HOURS.max}.` });
            return json(
              res,
              200,
              // A browser is told of no session only the desktop app shows: not by name anywhere in the report.
              await report(project, hours, { visible: toldOf(desktopOwner), prompting: () => requests.waitingSessions() }),
            );
          }
          if (organizer && path === "/api/v1/working-state/organization" && method === "POST") {
            try {
              const result = organizer.decide(await readBody(req));
              notify();
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // What the run's sessions sent about its tasks (src/team-updates.ts): the newest first `limit` of them, and how many came before.
          if (teamRuns && workClaims && path === "/api/v1/working-state/runs/updates" && method === "GET") {
            const limit = Number(url.searchParams.get("limit") ?? TEAM_UPDATES_SHOWN);
            if (!Number.isSafeInteger(limit) || limit < 1) return json(res, 400, { error: "The limit is a whole number from 1." });
            // The same for all of a project's tasks, in a run or not.
            const project = url.searchParams.get("project");
            if (project) return json(res, 200, workClaims.projectUpdates(project, limit));
            return json(res, 200, workClaims.runUpdates(url.searchParams.get("run") ?? "", limit));
          }
          // Pause all by itself: the workbench shows it on every view while it is on, whatever any project's Team setting.
          if (teamRuns && path === "/api/v1/working-state/runs/pause" && method === "GET") return json(res, 200, teamRuns.pausedAll());
          if (teamRuns && path === "/api/v1/working-state/runs/scoped" && method === "POST") {
            try {
              const body = await readBody(req);
              let result: unknown;
              if (body?.action === "resolve-handoff") result = await teamRuns.resolveHandoff(body.project, body.id);
              else if (body?.action === "execution") result = teamRuns.setExecution(body.project, body.mode, body.revision);
              else if (body?.action === "start" && typeof body.scope === "string" && Number.isSafeInteger(body.epoch)) {
                // As for a project's run: with `autonomy`, the goal and what the run may do without asking are one decision.
                if (body.autonomy !== undefined) {
                  if (!teamAutonomy) return json(res, 400, { error: "This engine has no Team autonomy." });
                  if (!desktopOwner) return json(res, 403, { error: "Set what a run may do without asking in the Agent Connector desktop app." });
                  const { autonomy, ...start } = body;
                  result = teamAutonomy.start(() => teamRuns.start(body.project, start), autonomy);
                } else result = teamRuns.start(body.project, body);
              } else if (body?.action === "set-leader" && Number.isSafeInteger(body.epoch)) result = teamRuns.chooseLeader(body.run, body.leader, body.epoch);
              else return json(res, 400, { error: "Check the workstream, action and leader revision." });
              notify();
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          if (teamRuns && path === "/api/v1/working-state/runs" && method === "POST") {
            try {
              const body = await readBody(req);
              let result: unknown;
              // Read first how the sessions waiting tasks name are listed now, so a task the act makes ready is offered
              // with it, and so is another task of the session whose offer the act ends.
              if (body?.action === "approve-task" || body?.action === "set-agent")
                await workClaims?.readForTask(body.task, body.action === "set-agent" ? body.agent : undefined);
              // The exact project id from the board, as for a setting; the run's own id for everything after.
              // With `autonomy`, the goal and what the run may do without asking are one decision (docs/team-autonomy.md).
              if (body?.action === "start" && body.autonomy !== undefined) {
                if (!teamAutonomy) return json(res, 400, { error: "This engine has no Team autonomy." });
                if (!desktopOwner) return json(res, 403, { error: "Set what a run may do without asking in the Agent Connector desktop app." });
                result = teamAutonomy.start(
                  () => teamRuns.start(body.project, { goal: body.goal, leader: body.leader, turnLimit: body.turnLimit }),
                  body.autonomy,
                );
              } else if (body?.action === "start") result = teamRuns.start(body.project, { goal: body.goal, leader: body.leader, turnLimit: body.turnLimit });
              else if (body?.action === "pause") result = teamRuns.pause(body.run);
              else if (body?.action === "resume") result = teamRuns.resume(body.run);
              else if (body?.action === "stop") result = teamRuns.stop(body.run);
              // `seen`: the limit the owner reviewed and the project's turns revision the page showed. Where turns can
              // move between runs it is required, so an edit opened before a move is never applied after it.
              else if (body?.action === "limit") result = teamRuns.setLimit(body.run, body.turnLimit, body.seen);
              // The owner moves unused turns between two runs of one project: the project's total stays what it was.
              else if (body?.action === "move-turns")
                result = teamRuns.moveTurns({ project: body.project, from: body.from, to: body.to, amount: body.turns, revision: body.revision });
              // Every run of one project, as the page listed them. Other projects go on.
              else if (body?.action === "pause-project") result = teamRuns.pauseProject(body.project, body.runs);
              else if (body?.action === "resume-project") result = teamRuns.resumeProject(body.project, body.runs);
              else if (body?.action === "set-leader") result = teamRuns.chooseLeader(body.run, body.leader);
              else if (body?.action === "approve-task") result = teamRuns.approveTask(body.task, body.revision);
              else if (body?.action === "set-reviewer") result = teamRuns.setReviewer(body.task, body.reviewer);
              else if (body?.action === "set-agent") result = teamRuns.setAgent(body.task, body.agent);
              // A task that exists already joins the run as it is (docs/team-adoption.md).
              else if (body?.action === "adopt-task")
                result = teamRuns.adoptTask(
                  body.run,
                  body.task,
                  // What the owner read: the revision, and the claim on it or null. Left out, nothing is adopted.
                  { revision: body.revision, claim: body.claim },
                  { key: body.key, agent: body.agent, reviewer: body.reviewer },
                );
              else if (workClaims && body?.action === "offer-again") result = await workClaims.offerAgain(body.task, body.held);
              // `held` and `mark` name what the page showed: what happened since is kept for the owner to see.
              else if (workClaims && body?.action === "clear-mark") result = workClaims.clearMark(body.task, body.mark, body.reason);
              else if (body?.action === "pause-all") result = teamRuns.pauseAll();
              else if (body?.action === "resume-all") result = teamRuns.resumeAll();
              else return json(res, 400, { error: "Unsupported run action." });
              notify();
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // Team autonomy (docs/team-autonomy.md): the owner reads what a run is allowed without asking and what was
          // done under it, and writes or withdraws that policy. Writing one is new standing authority, so only the
          // desktop app's owner can: a browser page can read it and withdraw it.
          if (teamAutonomy && path === "/api/v1/working-state/autonomy" && method === "GET") {
            const run = url.searchParams.get("run");
            if (!run) return json(res, 400, { error: "Name a run." });
            return json(res, 200, autonomyFor(await teamAutonomy.shown(run), toldOf(desktopOwner)));
          }
          // The readiness check for leaving a run unattended (docs/team-overnight.md): a read beside the run's policy,
          // with the same rules as that read. A browser is named no session it isn't told of.
          if (overnight && path === "/api/v1/working-state/overnight" && method === "GET") {
            const run = url.searchParams.get("run");
            if (!run) return json(res, 400, { error: "Name a run." });
            const check = await overnight(run, { visible: toldOf(desktopOwner), prompting: () => requests.waitingSessions() });
            return check ? json(res, 200, check) : json(res, 404, { error: "There's no such run." });
          }
          if (teamAutonomy && path === "/api/v1/working-state/autonomy" && method === "POST") {
            try {
              const body = await readBody(req);
              if (body?.action !== "withdraw" && !desktopOwner)
                return json(res, 403, { error: "Set what a run may do without asking in the Agent Connector desktop app." });
              const written = teamAutonomy.owner(body);
              // It is written by now: a session that can't be asked afterwards doesn't make that a failure.
              const view = await teamAutonomy.shown(written.run).catch(() => written);
              return json(res, 200, { ok: true, result: autonomyFor(view, toldOf(desktopOwner)) });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, error.code === "invalid" ? 400 : 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // Who could lead a run (docs/team-autonomy.md, "Who can lead"): whether one session meets what leading asks,
          // what it lacks, and who could instead. It reads only: naming a leader is decided by its own write.
          if (teamLeadership && path === "/api/v1/working-state/leadership" && method === "GET") {
            const project = url.searchParams.get("project");
            const session = url.searchParams.get("session");
            const run = url.searchParams.get("run");
            // A run says itself which project and which part of it: with none, the part where one would be started.
            const target = run ? teamLeadership.targetOf(run) : project ? { project, scope: url.searchParams.get("scope") ?? "", run: null } : null;
            if (!target) return json(res, run ? 404 : 400, { error: run ? "There's no such run." : "Name a project or a run." });
            const told = toldOf(desktopOwner);
            if (session !== null && !told(session)) return json(res, 404, { error: "There's no such session." });
            try {
              const view = await teamLeadership.view(target, session);
              return json(res, 200, { ...view, alternatives: view.alternatives.filter((a) => told(a.session)) });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, error.code === "invalid" ? 400 : 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // The project coordinator's authority (ADR 0012): the owner reads it with what was done under it and what
          // the coordinator asks, writes or withdraws it, and decides an escalation. Writing one is new standing
          // authority, so only the desktop app's owner can: a browser page can read it, withdraw it and decide an
          // escalation (raising a run's limit is a browser page's to do already).
          if (teamCoordination && path === "/api/v1/working-state/coordination" && method === "GET") {
            const project = url.searchParams.get("project");
            if (!project) return json(res, 400, { error: "Name a project." });
            return json(res, 200, { ...teamCoordination.view(project), canGrant: desktopOwner } satisfies CoordinationView);
          }
          if (teamCoordination && path === "/api/v1/working-state/coordination" && method === "POST") {
            try {
              const body = await readBody(req);
              if ((body?.action === "grant" || body?.action === "appoint") && !desktopOwner)
                return json(res, 403, { error: "Set what a coordinator may decide in the Agent Connector desktop app." });
              let result: unknown;
              if (body?.action === "grant") result = teamCoordination.grant(body.project, body.authority);
              // The coordinator and its authority as one decision: both are made, or neither.
              else if (body?.action === "appoint") result = await teamCoordination.appoint(body.project, body.session, body.role, body.authority);
              else if (body?.action === "withdraw") result = teamCoordination.withdraw(body.project, body.expected);
              else if (body?.action === "decide") result = teamCoordination.decide(body.project, body);
              else return json(res, 400, { error: "Unsupported coordination action." });
              notify();
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, error.code === "invalid" ? 400 : 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // Team wake-ups (docs/team.md): the owner reads them with their causes, states and why each waits, and per
          // provider whether billing would refuse deliveries now; and dismisses an uncertain one. No agent tool.
          if (teamWakes && path === "/api/v1/working-state/wakes" && method === "GET") {
            const run = url.searchParams.get("run");
            const project = url.searchParams.get("project");
            return json(res, 200, {
              wakes: teamWakes.list({ run, project }),
              unsent: run ? teamWakes.unsent(run) : [],
              billing: teamWakes.billing(),
            });
          }
          if (teamWakes && path === "/api/v1/working-state/wakes" && method === "POST") {
            try {
              const body = await readBody(req);
              if (body?.action !== "dismiss") return json(res, 400, { error: "Unsupported wake-up action." });
              const result = teamWakes.dismiss(String(body.wake ?? ""));
              notify();
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // A run's plans (docs/team.md): the owner reads each revision with the card's facts, and approves, edits or
          // declines the one that waits. Only the owner's page calls these: an agent proposes with propose_plan, and
          // is told nothing these routes show.
          if (teamPlans && path === "/api/v1/working-state/plans" && method === "GET") {
            try {
              const plan = url.searchParams.get("plan");
              if (plan) return json(res, 200, { card: await teamPlans.card(plan) });
              const run = url.searchParams.get("run");
              if (run) return json(res, 200, await teamPlans.ofRun(run));
              const project = url.searchParams.get("project");
              if (project) return json(res, 200, { project, workstreams: teamPlans.workstreams(project) });
              return json(res, 400, { error: "Name a plan, a run or a project." });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, 404, { error: error.message, code: error.code });
              throw error;
            }
          }
          if (teamPlans && path === "/api/v1/working-state/plans" && method === "POST") {
            try {
              const body = await readBody(req);
              let result: unknown;
              // Each decision names the plan and the revision the owner was shown: any other revision changes nothing.
              if (body?.action === "approve") {
                // How the sessions it names are listed now: approving offers them the tasks that are ready.
                await workClaims?.readWaiting(teamPlans.named(body.plan));
                result = teamPlans.approve(body.plan, body.revision);
              } else if (body?.action === "decline") result = teamPlans.decline(body.plan, body.revision);
              else if (body?.action === "edit") result = teamPlans.edit(body.plan, body.revision, body.proposal);
              else if (body?.action === "describe-workstream")
                result = teamPlans.describeWorkstream(body.workstream, { purpose: body.purpose, hideFromAgents: body.hideFromAgents });
              else return json(res, 400, { error: "Unsupported plan action." });
              // The store tells open pages of a committed change itself, once (its onChange, src/compose.ts): no notify() here.
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, error.code === "invalid" ? 400 : 409, { error: error.message, code: error.code });
              throw error;
            }
          }
          // The sessions the owner could write to from the Team page, each with the stamp a message to it names.
          if (teamRecipients && path === "/api/v1/working-state/recipients" && method === "GET") {
            const project = url.searchParams.get("project");
            if (!project) return json(res, 400, { error: "A project is required." });
            return json(res, 200, { project, recipients: await teamRecipients.list(project, toldOf(desktopOwner)) });
          }
          // The sessions the owner could designate in a project now, by the engine's own placement of each.
          if (workClaims && path === "/api/v1/working-state/designations/candidates" && method === "GET") {
            try {
              const project = url.searchParams.get("project");
              return json(res, 200, { project, candidates: await workClaims.candidates(project) });
            } catch (error) {
              if (error instanceof ClaimError) return json(res, 400, { error: error.message });
              throw error;
            }
          }
          // Reviews by task or by reviewer session, for the owner's pages: what the board shows of each review, whatever
          // became of its proposal, so a page can follow one task's reviews or one session's. The newest 200, with
          // whether there are more.
          if (workClaims && path === "/api/v1/working-state/reviews" && method === "GET") {
            const [task, session] = [url.searchParams.get("task"), url.searchParams.get("session")];
            if (!task === !session) return json(res, 400, { error: "Name a task or a session, one of the two." });
            return json(res, 200, { ...(task ? { task } : { session }), ...workClaims.reviewsOf({ task, session }) });
          }
          if (workClaims && path === "/api/v1/working-state/events" && method === "GET") {
            const task = url.searchParams.get("task");
            if (!task) return json(res, 400, { error: "Name the task." });
            return json(res, 200, { task, events: workClaims.events(task) });
          }
          // The owner's guidelines: advice agents may read, which the engine never enforces. Reading with no project
          // lists every project that has some, without text; with one, it shows that project's current version.
          // Saving makes the next version, and names the version the owner was looking at.
          if (workGuidelines && path === "/api/v1/working-state/guidelines" && (method === "GET" || method === "POST")) {
            try {
              if (method === "GET") {
                if (!url.searchParams.has("project")) return json(res, 200, { schema: GUIDELINES_SCHEMA, projects: workGuidelines.projects() });
                return json(res, 200, workGuidelines.view(url.searchParams.get("project")));
              }
              const body = await readBody(req);
              // The exact project id the owner chose on the board: never resolved again, which could pick another project.
              // The store tells open pages of a save itself, once (its onChange, src/compose.ts): no notify() here.
              const result = workGuidelines.save(body?.project, body?.text, body?.expectedVersion);
              return json(res, 200, { ok: true, result });
            } catch (error) {
              if (error instanceof GuidelinesError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          // The owner's organization of the Workbench: workstreams, and where tasks and top sessions are shown
          // (docs/workbench-workstreams-and-board-transition.md). The owner's own credential, a paired browser's
          // included, as for every route here. It is for display: it authorizes nothing, and changes no task or session.
          // A refused write answers with the organization as it is now, so the page can show what changed. The store
          // tells open pages of a committed change itself, once (its onChange, src/compose.ts): no notify() here.
          // Older pages stop probing on null. No engine starts a writer for the former initiative service.
          if (workstreams && path === "/api/v1/workbench/workstreams/initiative")
            return method === "GET" ? json(res, 200, null) : json(res, 404, { error: "Unavailable." });
          if (workstreams && path === "/api/v1/workbench/workstreams/earlier") {
            if (method !== "GET") return json(res, 405, { error: "Unsupported method." });
            return json(res, 200, workstreams.earlier());
          }
          if (workstreams && path === "/api/v1/workbench/workstreams/activity") {
            if (method !== "GET") return json(res, 405, { error: "Unsupported method." });
            const query = url.searchParams;
            const project = query.get("project");
            const result = project === null ? null : workstreams.activity(project, query.get("stream"), query.get("kind") ?? "All", query.get("before"));
            return result ? json(res, 200, result) : json(res, 400, { error: "Unknown activity scope or cursor." });
          }
          if (workstreams && path === "/api/v1/workbench/workstreams") {
            if (method === "GET") return json(res, 200, workstreams.snapshot());
            if (method !== "POST") return json(res, 405, { error: "Unsupported method." });
            try {
              return json(res, 200, { ok: true, ...workstreams.apply(await readBody(req)) });
            } catch (error) {
              if (!(error instanceof WorkstreamError)) throw error;
              if (error.code === "invalid") return json(res, 400, { error: error.message, code: error.code });
              return json(res, 409, { error: error.message, code: error.code, snapshot: workstreams.snapshot() });
            }
          }
          if (path === "/api/v1/working-state/tasks" && method === "POST") {
            try {
              const body = await readBody(req);
              if (body?.action === "import") {
                const raw = body.file as { tasks?: unknown } | null | undefined;
                const file = raw && typeof raw === "object" && Array.isArray(raw.tasks) ? { ...raw, tasks: raw.tasks.map(withCanonicalProject) } : raw;
                const added = workingState.importFile(file);
                notify();
                return json(res, 200, { ok: true, added: added.map((t) => t.id) });
              }
              if (body?.action === "update") {
                const edited = withCanonicalProject(body.task);
                // Setting a run's task to Done over a proposal that waits is for what the owner was shown of it.
                const task = workClaims
                  ? await workClaims.editTask(edited, body.expectedRevision, body.shown)
                  : workingState.update(edited, body.expectedRevision);
                notify();
                return json(res, 200, { ok: true, task });
              }
              return json(res, 400, { error: "Unsupported task action." });
            } catch (error) {
              if (error instanceof TaskError) return json(res, 409, { error: error.message });
              throw error;
            }
          }
          if (path === "/api/v1/messaging/sign-out-browsers" && method === "POST") {
            if ((await readBody(req))?.confirmed !== true) return json(res, 400, { error: "Confirm signing out browsers." });
            auth.signOutBrowsers();
            messaging?.messenger.audit.record({ kind: "user" }, "sign-out-browsers", null, "signed-out", null);
            for (const stream of streams) stream.end();
            return json(res, 200, { signedOut: true });
          }
          if (messaging && (await handleMessagingWorkbench(req, res, path, method, { ...messaging, readBody, json }))) {
            if (method === "POST") notify();
            return;
          }
        }
      }

      // --- reading ---
      if (method === "GET") {
        if (
          messaging &&
          (path === "/api/v1/messages" || path === "/api/v1/messages/held") &&
          (await handleAgentApi(req, res, path, method, { ...messaging, readBody, json }))
        )
          return;
        if (path === "/api/sessions") {
          for (const i of integrations.all()) await i.workbench?.nativeStart?.reconnect?.();
          const limit = Number(url.searchParams.get("limit") ?? 300);
          const rows = listSessions(db, integrations, live, requests.waitingSessions(), limit, reachable, undefined, organizer?.listed());
          return json(res, 200, withProjects(withStops(desktopOwner ? rows : rows.filter((s) => !desktopSession(s.key)))));
        }
        const session = /^\/api\/sessions\/([^/]+)$/.exec(path);
        if (session) {
          let key: string;
          try {
            key = decodeURIComponent(session[1]);
          } catch {
            return json(res, 400, { error: "invalid session key" });
          }
          const root = url.searchParams.get("nativeRoot");
          if (!desktopOwner && desktopSession(key)) return json(res, 404, { error: "no such session" });
          const split = key.indexOf(":");
          const start = integrations.get(key.slice(0, split))?.workbench?.nativeStart;
          if (root !== null) {
            if (!desktopOwner) return json(res, 403, { error: "Desktop lookup required." });
            if (!start || (start.ready && !(await start.ready(key.slice(split + 1), root)))) return json(res, 404, { error: "Waiting for native setup." });
          } else await start?.reconnect?.(key.slice(split + 1));
          const [found] = withProjects(withStops(listSessions(db, integrations, live, requests.waitingSessions(), 1, reachable, key)));
          if (
            root !== null &&
            (!found ||
              found.parentKey !== undefined ||
              found.project !== root ||
              !found.cwd ||
              messaging?.projects.contactPlacement(found.cwd)?.workspace !== root)
          )
            return json(res, 404, { error: "Waiting for native setup." });
          return found ? json(res, 200, found) : json(res, 404, { error: "no such session" });
        }
        if (path === "/api/summary") {
          const today = summary(db, Number(url.searchParams.get("since") ?? startOfToday()));
          const availability = cursorAvailability(nativeUsage());
          if (availability) today.availability = availability;
          return json(res, 200, today);
        }
        if (path === "/api/stats") {
          const edges = parseEdges(url.searchParams.get("edges"));
          if (!edges) return json(res, 400, { error: "edges: 2 to 400 increasing times" });
          const agents = url.searchParams.get("view") === "agents";
          const report = agents ? agentUsage(db, edges, desktopOwner) : stats(db, edges);
          const reading = desktopOwner && agents && cursorReading?.();
          if (reading && reading.at >= edges[0] && reading.at < edges[edges.length - 1]) Object.assign(report, { cursorReading: reading });
          const availability = cursorAvailability(nativeUsage());
          if (availability) report.availability = availability;
          return json(res, 200, report);
        }
        if (path === "/api/requests")
          return json(
            res,
            200,
            requests.cards().filter((card) => desktopOwner || !desktopSession(card.agent)),
          );
        if (path === "/api/hooks") return json(res, 200, Object.fromEntries(HOOK_AGENTS.map((a) => [a, hookStatus(a)])));
        if (path === "/api/quotas") return json(res, 200, displayQuotas(desktopOwner));
        // Read-only: what the registry holds about each signed-in account. It changes nothing and reaches no service.
        if (path === "/api/registry") {
          return registry
            ? json(res, 200, registryView(registry, quotas?.list() ?? []))
            : json(res, 404, { error: "The capability registry is not available." });
        }
        // Exchange rates for approximate summaries, fetched only when the page asks (the user turned conversion on).
        if (path === "/api/fx") {
          const since = url.searchParams.get("since") ?? "";
          if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return json(res, 400, { error: "since: a day, YYYY-MM-DD" });
          return json(res, 200, await fx.get(since));
        }
        // The plugins' states, for Settings: read when asked (Claude Code's
        // takes a second or two, without holding the engine up).
        if (path === "/api/integrations") {
          if (claudeQualification || isolatedDesktop)
            return json(res, 200, { claudePlugin: { installed: null, install: "" }, deepseekPlugin: { state: "no-harness", file: "", install: "" } });
          const project = resolve(import.meta.dirname, "..");
          const npm = (script: string) => `npm --prefix "${project}" run ${script}`;
          return json(res, 200, {
            claudePlugin: { installed: await pluginInstalledAsync(), install: npm("plugin:install") },
            deepseekPlugin: { ...dshPluginView(), file: dshPatchPath(), install: npm("dsh-plugin:install") },
          });
        }
        const conv = /^\/api\/sessions\/(.+)\/conversation$/.exec(path);
        if (conv) {
          const key = decodeURIComponent(conv[1]);
          if (!desktopOwner && desktopSession(key)) return json(res, 404, { error: "no such session" });
          const split = key.indexOf(":");
          await integrations.get(key.slice(0, split))?.workbench?.nativeStart?.reconnect?.(key.slice(split + 1));
          const limit = Number(url.searchParams.get("limit") ?? 300);
          if (url.searchParams.get("plan") === "1") {
            const view = conversationView(db, engine, key, limit, true, url.searchParams.get("source"), integrations);
            return view ? json(res, 200, view) : json(res, 404, { error: "no such session" });
          }
          const view = conversationView(db, engine, key, limit, false, undefined, integrations);
          if (!view) return json(res, 404, { error: "no such session" });
          // `read=1` also asks whether the log could be read: a list alone can't say that no items isn't "said nothing".
          return json(res, 200, url.searchParams.get("read") === "1" ? { items: view.items, unreadable: view.unreadable === true } : view.items);
        }
        const changes = /^\/api\/sessions\/([^/]+)\/changes$/.exec(path);
        if (changes) return json(res, 200, turnChangesOf(db, decodeURIComponent(changes[1])));
        const replied = /^\/api\/sessions\/([^/]+)\/reply\/([\w-]+)$/.exec(path);
        if (replied) {
          const key = decodeURIComponent(replied[1]);
          if (!desktopOwner && desktopSession(key)) return json(res, 404, { error: "no such reply" });
          const to = replyTarget(key);
          const status = to?.replies.status(to.id, replied[2]);
          return status ? json(res, 200, status) : json(res, 404, { error: "no such reply" });
        }
        const stopped = /^\/api\/v1\/sessions\/([^/]+)\/stop\/([\w-]+)$/.exec(path);
        if (stopped && messaging) {
          const key = decodeURIComponent(stopped[1]);
          if (!desktopOwner && desktopSession(key)) return json(res, 404, { error: "no such stop request" });
          const at = key.indexOf(":");
          const status = messaging.integrations.get(key.slice(0, at))?.interrupt?.status(key.slice(at + 1), stopped[2]);
          return status ? json(res, 200, status) : json(res, 404, { error: "no such stop request" });
        }
        if (path === "/api/stream") {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
          res.write("retry: 2000\n\n");
          if (desktopOwner) desktopStreams.add(res);
          streams.add(res);
          req.on("close", () => streams.delete(res));
          return;
        }
      }

      // --- the hook: held open until the user answers or the hook goes away ---
      const hooked = /^\/api\/hook\/(claude|codex)\/permission$/.exec(path);
      if (method === "POST" && hooked) {
        const agent = hooked[1] as HookAgent;
        const payload = await readBody(req);
        const parsed = agent === "codex" ? parseCodexRequest(payload) : parseClaudeRequest(payload);
        if (!parsed) return json(res, 400, { error: "not a permission request" });
        // Codex runs the hook even when another reviewer decides: hold it only
        // when this turn's approvals go to the user; otherwise no answer, and
        // Codex goes on as it would without the hook.
        if (agent === "codex" && !codexReviewerIsUser(payload)) {
          console.log(`[requests] codex ${parsed.toolName}: this turn's reviewer isn't the user; not held`);
          res.writeHead(204);
          return res.end();
        }
        let done = false;
        const at = Date.now();
        const label = `${parsed.toolName} "${parsed.summary.slice(0, 60)}"`;
        const id = requests.add(agent, parsed, (output) => {
          done = true;
          console.log(`[requests] answered ${label} after ${Date.now() - at} ms`);
          if (output) json(res, 200, output);
          else {
            res.writeHead(204);
            res.end();
          }
        });
        console.log(`[requests] waiting: ${agent} ${label} (session ${parsed.sessionId.slice(0, 8)})`);
        res.on("close", () => {
          if (done) return;
          console.log(`[requests] withdrawn ${label} after ${Date.now() - at} ms: the hook stopped waiting`);
          requests.withdraw(id);
        });
        return;
      }

      // --- the user's actions ---
      if (method === "POST") {
        if (path === "/api/v1/workbench/launchers") {
          const { id, action, workspace, token, revision, confirmHostedStart } = (await readBody(req)) ?? {};
          const launcher = availableLaunchers().find((l) => l.info.id === id);
          if (!launcher) return json(res, 404, { error: "This engine can't open that kind of session." });
          const releases = releaseOf(launcher);
          if (releases) {
            if (!desktopOwner) return json(res, 403, { error: "Desktop owner required." });
            if (action !== "close") {
              const state = releases.status();
              if (action !== "open" || confirmHostedStart !== true || !state?.current || !state.billingReady || workspace !== state.workspace)
                return json(res, 409, { error: "Review the selected release, billing and workspace and confirm hosted startup." });
            }
          }
          if (launcher.profile && !desktopOwner) return json(res, 403, { error: "Use the desktop app for this execution profile." });
          const consentRevision = typeof revision === "string" ? revision : undefined;
          const selection = action === "recover" || action === "discard";
          if (selection && !desktopOwner) return json(res, 403, { error: "Manage saved sessions in the desktop app." });
          if (selection && typeof token !== "string") return json(res, 400, { error: "Select a saved session." });
          if (action !== "open" && action !== "close" && !selection) return json(res, 400, { error: "Expected open, recover, discard or close." });
          if (action === "open" && (typeof workspace !== "string" || !isAbsolute(workspace)))
            return json(res, 400, { error: "Enter the full path to a local workspace." });
          try {
            if (action === "recover") return json(res, 200, { key: await launcher.recover(token as string, consentRevision) });
            if (action === "discard") launcher.discard(token as string);
            if (action === "close") await launcher.close();
            return json(res, 200, action === "open" ? { key: await launcher.open(workspace as string, consentRevision) } : {});
          } catch (error) {
            return json(res, 409, { error: (error as Error).message });
          } finally {
            notify();
          }
        }
        const decide = /^\/api\/requests\/([\w-]+)\/decision$/.exec(path);
        if (decide) {
          const body = await readBody(req);
          if (!isDecision(body)) return json(res, 400, { error: "Invalid request decision." });
          if (body.kind === "always" && requests.get(decide[1])?.sessionRead && !desktopOwner)
            return json(res, 403, { error: "Allow session reads in the desktop app." });
          const pending = requests.get(decide[1]);
          if (!desktopOwner && pending && desktopSession(pending.agent)) return json(res, 403, { error: "Use the desktop app to decide this request." });
          if (
            body.kind === "answer" &&
            pending?.agent === "claude" &&
            pending.transcriptPath &&
            watch.answered(pending.id, pending.transcriptPath, pending.toolName, pending.input, pending.createdAt)
          ) {
            watch.forget(pending.id);
            requests.settle(pending.id);
            return json(res, 409, { error: "This question has already been answered in Claude Code." });
          }
          const error = requests.decide(decide[1], body);
          return error ? json(res, 409, { error }) : json(res, 200, { ok: true });
        }
        const open = /^\/api\/sessions\/([^/]+)\/open$/.exec(path);
        if (open) {
          const key = decodeURIComponent(open[1]);
          const at = key.indexOf(":");
          const link = at > 0 ? appLink(key.slice(0, at), key.slice(at + 1)) : null;
          if (!link) return json(res, 400, { error: "This session's app can't be opened from here." });
          openLink(link);
          console.log(`[open] ${link.split("?")[0]} for ${key.slice(0, 24)}`);
          return json(res, 200, { ok: true });
        }
        if (messaging && path === "/api/v1/dev/messages" && (await handleAgentApi(req, res, path, method, { ...messaging, readBody, json }))) return;
        // The user's decision on a held message (first contact): workbench credential only (the default).
        if (messaging && HELD_DECISION.test(path) && (await handleAgentApi(req, res, path, method, { ...messaging, readBody, json }))) return;
        const stop = /^\/api\/v1\/sessions\/([^/]+)\/stop$/.exec(path);
        if (stop && messaging) {
          const key = decodeURIComponent(stop[1]);
          if (!desktopOwner && desktopSession(key)) return json(res, 403, { error: "Use the desktop app to stop this session." });
          const at = key.indexOf(":");
          const interrupt = at > 0 ? messaging.integrations.get(key.slice(0, at))?.interrupt : undefined;
          if (!interrupt) return json(res, 400, { error: "This agent's turns can't be stopped from Agent Connector." });
          const asked = await interrupt.request(key.slice(at + 1));
          if ("error" in asked) return json(res, 409, asked);
          console.log(`[stop] asked ${key.slice(0, 20)} to stop its turn`);
          return json(res, 200, asked);
        }
        const reply = /^\/api\/sessions\/([^/]+)\/reply$/.exec(path);
        if (reply) {
          const key = decodeURIComponent(reply[1]);
          const body = await readBody(req);
          // The Team room's condition on a message (leadingRefusal in src/team-runs.ts). It is read and taken out of
          // the body here, so every check below sees the body it always saw; it is asked last, just before the send.
          const conditional = Object.hasOwn(body, "leading");
          const { leading } = body;
          delete body.leading;
          // The same for a session that is written to as itself and not as a leader (src/team-recipient.ts).
          const direct = Object.hasOwn(body, "recipient");
          const { recipient } = body;
          delete body.recipient;
          if (conditional && direct) return json(res, 400, { error: "A message names who it is for one way: `leading` or `recipient`." });
          const { text } = body;
          if (!desktopOwner && desktopSession(key)) return json(res, 403, { error: "Use the desktop app to reply in this session." });
          if (typeof text !== "string") return json(res, 400, { error: "Reply text must be a string." });
          if (!text.trim()) return json(res, 400, { error: "Nothing to send." });
          const to = replyTarget(key);
          if (!to) return json(res, 400, { error: "This agent does not have a connected reply channel." });
          const statement = to.replies.ownerStatement;
          if (statement !== undefined || Object.hasOwn(body, "attestation")) {
            if (
              !desktopOwner ||
              !desktopSession(key) ||
              !statement ||
              body.attestation !== statement ||
              Object.keys(body).length !== 2 ||
              !Object.hasOwn(body, "text") ||
              !Object.hasOwn(body, "attestation")
            )
              return json(res, 403, { error: "This request requires the exact desktop owner confirmation." });
          }
          // Who leads is the ledger's, and is asked before anything is read of the session: its answers are as they were.
          const notLeading = conditional ? leadingRefusal(teamRuns, leading, key) : null;
          if (notLeading) return json(res, notLeading.status, { error: notLeading.error, code: notLeading.code });
          // Read once here, where an integration can be asked, and again without waiting at the channel's last step. A
          // message for a leader is held to its session as well: the ledger doesn't say whether the session that leads
          // is still open in the project, in a folder that is verified, on the channel the message was taken for.
          const held =
            !direct && !conditional
              ? null
              : teamRecipients
                ? await (direct ? teamRecipients.hold(recipient, key) : teamRecipients.holdNow((leading as { project: string }).project, key))
                : { refusal: { status: 409 as const, code: "recipient-gone", error: "This engine can't check who a message is for. Nothing was sent." } };
          if (held && "refusal" in held) return json(res, held.refusal.status, { error: held.refusal.error, code: held.refusal.code });
          const sameSession = held ? () => held.check()?.error : undefined;
          const beforePrompt = conditional ? () => leadingRefusal(teamRuns, leading, key)?.error ?? sameSession?.() : sameSession;
          const ownerCurrent =
            desktopOwner && desktopSession(key)
              ? (sessionId: string) => {
                  if (sessionId !== to.id || res.destroyed || res.writableEnded || !desktopSession(key) || replyTarget(key)?.replies !== to.replies)
                    return false;
                  const fresh = auth.check(req);
                  return fresh.ok && fresh.via === "app" && !beforePrompt?.();
                }
              : undefined;
          if (ownerCurrent && statement) Object.assign(ownerCurrent, { attestation: statement });
          // Asked again after the wait for the session's reading. Repeated after billing and at the channel's last
          // reversible step. This never grants desktop consent.
          const notLeader = conditional ? leadingRefusal(teamRuns, leading, key) : null;
          if (notLeader) return json(res, notLeader.status, { error: notLeader.error, code: notLeader.code });
          if (beforePrompt && workClaims && leading && typeof leading === "object" && Object.hasOwn(leading, "epoch")) {
            const target = leading as import("./team-execution.ts").ExecutionTarget;
            Object.assign(beforePrompt, { record: () => workClaims.replying(key, target) });
          }
          const left = await to.replies.send(to.id, text, undefined, ownerCurrent, beforePrompt);
          if ("error" in left) return json(res, 409, left);
          console.log(`[reply] queued ${text.length} characters for session ${key.slice(0, 20)}`);
          return json(res, 200, left);
        }
        if (path === "/api/balances/toolbar-currency" && quotas) {
          const { agent, account, currency } = await readBody(req);
          if (typeof agent !== "string" || typeof account !== "string" || typeof currency !== "string")
            return json(res, 400, { error: "agent, account and currency must be strings." });
          const error = quotas.balances.setToolbarCurrency(agent, account, currency);
          if (error) return json(res, 400, { error });
          quotas.changed();
          return json(res, 200, displayQuotas(desktopOwner));
        }
        if (path === "/api/balances/stop-counting" && quotas) {
          const { key } = await readBody(req);
          if (typeof key !== "string") return json(res, 400, { error: "key must be a string." });
          const error = quotas.balances.stopCounting(key);
          if (error) return json(res, 409, { error });
          quotas.changed();
          return json(res, 200, displayQuotas(desktopOwner));
        }
        if (path === "/api/balances/reference" && quotas) {
          const { key } = await readBody(req);
          if (typeof key !== "string") return json(res, 400, { error: "key must be a string." });
          const error = quotas.balances.resetReference(key);
          if (error) return json(res, 404, { error });
          quotas.changed();
          return json(res, 200, displayQuotas(desktopOwner));
        }
        if (path === "/api/quotas/refresh") {
          await quotas?.refresh(true);
          return json(res, 200, displayQuotas(desktopOwner));
        }
        const hookSwitch = /^\/api\/hooks\/(claude|codex)$/.exec(path);
        if (hookSwitch) {
          const agent = hookSwitch[1] as HookAgent;
          const { enabled } = await readBody(req);
          if (typeof enabled !== "boolean") return json(res, 400, { error: "Hook enabled setting must be a boolean." });
          const status = enabled ? installHook(agent) : removeHook(agent);
          console.log(`[hooks] ${agent} approval hook turned ${enabled ? "on" : "off"} from the page (${status.settings})`);
          return json(res, 200, Object.fromEntries(HOOK_AGENTS.map((a) => [a, hookStatus(a)])));
        }
      }

      if (path.startsWith("/api/")) return json(res, 404, { error: "not found" });

      // The page and its files; anything else falls back to the page.
      const file = normalize(join(webDir, path === "/" ? "index.html" : decodeURIComponent(path)));
      const inside = file.startsWith(webDir + sep);
      const body = await readFile(inside ? file : join(webDir, "index.html")).catch(() => readFile(join(webDir, "index.html")));
      // Served from this machine, so a browser's copy saves nothing; and each build's new file names would pile up.
      res.writeHead(200, { "content-type": TYPES[extname(inside ? file : ".html")] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch (error) {
      if (error instanceof RequestBodyError) {
        if (error.status === 413) res.setHeader("connection", "close");
        return json(res, error.status, { error: error.message });
      }
      if ((error as any)?.code === "ENOENT") {
        res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
        return res.end("The page is not built yet. Run: npm run build:web");
      }
      console.error("[server]", error);
      if (!res.headersSent) json(res, 500, { error: String(error) });
    }
  });
  // A hook may wait for hours: no idle timeouts on held requests.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  // Tell the hook where to find this server once the port is ours, and forget
  // it on the way out. An engine that never bound the port (another one has
  // it) registers no cleanup, and the pid check keeps a newer engine's file.
  function publish() {
    if (startClaudeReads && messaging) {
      const reads = startClaudeReads();
      claudeReadPilot = reads.claudeReadPilot;
      claudeBillingBlocked = reads.billingBlocked === true;
      messaging.memoryIntegration = reads.memoryIntegration;
    }
    publishServerFile(dataDir, { port, hookKey, pid: process.pid, instance });
    onExit(() => {
      try {
        claudeReadPilot?.close();
      } catch {} // Process exit still invalidates the private relay binding.
      try {
        removeServerFile(dataDir);
      } catch {} // on the way out there is nowhere left to say so
    });
  }
  if (!externalShutdown) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
      process.on(signal, () => process.exit(0));
    }
  }

  server.on("close", () => claudeReadPilot?.close());
  if (boundServer) publish();
  else {
    server.once("listening", publish);
    server.listen(port, "127.0.0.1");
  }
  return server;
}
