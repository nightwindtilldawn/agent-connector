// Starts the engine and the workbench server.
import { join, resolve } from "node:path";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { alive, readServerFile } from "../app/engine.mjs";
import { config } from "./config.ts";
import { needsBillingUpgrade, openDb, tidyLedger } from "./db.ts";
import { Engine } from "./engine.ts";
import { sameGrokConversation } from "./grok-recovery.ts";
import { grokLaunchExecutable } from "./grok-managed.ts";
import { grokLaunchers } from "./grok-profiles.ts";
import { drainEngineTasks, guardEngineStartup, installEngineShutdown } from "./engine-shutdown.ts";
import { startServer } from "./server.ts";
import { runningEngine } from "./server-file.ts";
import { Requests } from "./requests.ts";
import { logToFile } from "./log-file.ts";
import { TRANSCRIPT_AGENTS } from "./agents/index.ts";
import { Registry } from "./registry/registry.ts";
import { watchClients } from "./client-compatibility.ts";
import { clientAdapters } from "./agents/client-adapters.ts";
import { observeReading, recordedToolStartup, seedAgents, toolStartupFeed } from "./registry/feed.ts";
import { superviseRelay } from "./relay/supervisor.ts";
import { AntigravityChannel } from "./antigravity-channel.ts";
import { importAntigravityUsage } from "./agents/antigravity-usage.ts";
import { antigravityQuota } from "./agents/antigravity-quota.ts";
import { ClaudeChannel } from "./claude-channel.ts";
import { channelDir } from "./plugin-install.ts";
import { dshChannelDir } from "./dsh-plugin-install.ts";
import { DeepSeekAsks } from "./deepseek-asks.ts";
import { CodexQuestions } from "./agents/codex-questions.ts";
import { TurnRecords, type TurnMove } from "./turn-records.ts";
import { TurnChanges } from "./turn-changes.ts";
import { Quotas, type QuotaReading } from "./quotas.ts";
import { claudeQuota } from "./agents/claude-quota.ts";
import { codexQuota } from "./agents/codex-quota.ts";
import { grokQuota } from "./agents/grok-quota.ts";
import { grokBotQuota } from "./agents/grok-bot.ts";
import { deepseekQuota } from "./agents/deepseek-quota.ts";
import { workbenchIntegrations } from "./messaging/integrations/index.ts";
import { isUnavailable, toolAllowed, type AgentIntegration } from "./messaging/integration.ts";
import { listedTools } from "./messaging/agent-api.ts";
import { Readiness, readinessOf, readinessView, type ReadinessDeps, type ReadinessSubject } from "./messaging/readiness.ts";
import { BindLimiter, GRANT_SWEEP_MS, Grants } from "./messaging/grants.ts";
import { AgentAccess, type AccessSubject } from "./messaging/access.ts";
import { PolicyStore } from "./messaging/policy.ts";
import { nativeRoot } from "./native-start.ts";
import { Projects } from "./messaging/projects.ts";
import { directoryId } from "./messaging/project-consent.ts";
import { AgentTools, PROJECT_MEMORY_TOOLS, whoamiTool, type AgentTool, type ToolCall } from "./messaging/agent-tools.ts";
import { getRepliesTool, listSessionsTool, sendMessageTool } from "./messaging/messaging-tools.ts";
import { prunePlanReports, publishPlanTool } from "./plan-reports.ts";
import { Contact } from "./messaging/contact.ts";
import { TeamRuns } from "./team-runs.ts";
import { TeamWakes } from "./team-wakes.ts";
import { WorkClaims } from "./working-claims.ts";
import { callerOf, workingStateTools } from "./working-claims-tools.ts";
import { WorkGuidelines } from "./working-guidelines.ts";
import { guidelinesTool } from "./working-guidelines-tools.ts";
import { ledgerOwners } from "./session-hierarchy.ts";
import { hierarchyRelation } from "./working-reviews.ts";
import { WorkingState } from "./working-state.ts";
import { sessionStanding, Workstreams } from "./workstreams.ts";
import { checkouts } from "./workstream-checkouts.ts";
import { logOnce } from "./log-once.ts";
import { SessionView } from "./messaging/session-view.ts";
import { exchangeBudget, sessionRate } from "./messaging/limiters.ts";
import { Messenger } from "./messaging/messenger.ts";
import { ensureAgentKey, rotateAgentKey } from "./messaging/agent-key.ts";
import { ensureWorkbenchKey } from "./workbench-auth.ts";
import { createWorkbenchClaudeReads } from "./knowledge/workbench-claude-reads.ts";
import { SessionMemory } from "./knowledge/session-memory.ts";
import { workbenchReadDeployment } from "./knowledge/claude-read-deployment.ts";

// Reserve both the endpoint and the data directory before touching the ledger:
// even opening an older ledger can migrate its schema.
const finishStartup = guardEngineStartup();
const endpoint = createServer();
endpoint.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EADDRINUSE") console.error(error);
  else {
    const running = runningEngine(config.dataDir);
    console.error(
      running?.port === config.port
        ? `Agent Connector is already running (pid ${running.pid}): http://127.0.0.1:${config.port}`
        : `Port ${config.port} is in use by another program. Set AGENT_CONNECTOR_PORT to another port.`,
    );
  }
  process.exit(1);
});
endpoint.listen(config.port, "127.0.0.1");
await once(endpoint, "listening");
mkdirSync(config.dataDir, { recursive: true });
const directoryLock = new DatabaseSync(join(config.dataDir, "engine-lock.sqlite"));
try {
  directoryLock.exec("BEGIN EXCLUSIVE");
} catch (error) {
  if ((error as { errcode?: number }).errcode !== 5) throw error;
  console.error("Agent Connector is already running in this data directory.");
  process.exit(1);
}
// A live legacy owner may be too busy to answer an HTTP probe.
const published = readServerFile(config.dataDir);
if (published && Number.isSafeInteger(published.pid) && published.pid > 0 && published.pid !== process.pid && alive(published.pid)) {
  console.error(`This data directory names a live process (pid ${published.pid}). Check the existing engine before starting another.`);
  process.exit(1);
}
const ledger = join(config.dataDir, "ledger.db");
if (needsBillingUpgrade(ledger)) {
  // Acknowledging the change only installs Subscription Only. No IPC response can grant paid execution.
  const deferred = () => {
    console.error(
      "Billing upgrade deferred. Open the desktop app to review which messages, replies, answers and memory tasks will be blocked before upgrading.",
    );
    process.exit(1);
  };
  if (!process.send) deferred();
  process.once("disconnect", deferred);
  const answer = once(process, "message");
  process.send!("billing-upgrade");
  if ((await answer)[0] !== "install-subscription-only") deferred();
  process.off("disconnect", deferred);
}
logToFile(config.dataDir);
const db = openDb(ledger);
const engine = new Engine(db, TRANSCRIPT_AGENTS);
const webDir = resolve(import.meta.dirname, "..", "dist", "web");
const requests = new Requests();
const channel = new ClaudeChannel(channelDir());
const deepseekChannel = new ClaudeChannel(dshChannelDir());
const antigravityChannel = new AntigravityChannel(join(config.dataDir, "antigravity-channel"), 60_000);
// Agent messaging (Stage 7). The agents that take part, each with the capabilities it has; adding one is a
// module and a line here (docs/stage-7-design.md §7).
const integrations = workbenchIntegrations(db, { claude: channel, deepseek: deepseekChannel, antigravity: antigravityChannel });
if (!integrations.checksBilling) throw new Error("The engine requires billing enforcement.");
// Subordinate agent sessions never take part in messaging: no messaging without the ledger's session owners.
if (!integrations.checksOwnership) throw new Error("Agent messaging needs the session owners from the ledger.");
const access = new AgentAccess(db);
const projects = new Projects(db);
const policy = new PolicyStore(config.dataDir);
// Team runs (docs/team.md): the turn limit and the pauses join messaging's limiters, so a turn is reserved in the
// transaction that allows a delivery. With no run and nothing paused, the limiter allows everything and writes nothing.
const teamRuns = new TeamRuns(db, {
  settings: (project) => workClaims.settings(project),
  onChange: () => engine.emit("change"),
});
const messenger = new Messenger(db, integrations, {
  projects,
  access,
  policy: () => policy.get(),
  limiters: (ledger, exchanges) => [exchangeBudget(exchanges), sessionRate(ledger), teamRuns.limiter],
});
// Tool readiness (src/messaging/readiness.ts): what relays report at startup, joined when asked with the declared
// tools, the live grants and the access record. It is shown to the owner, to a session about itself and to a
// session the owner designated to offer work. Nothing reads it to allow or refuse a call.
const readiness = new Readiness();
const readinessDeps: ReadinessDeps = {
  integrations,
  get grants() {
    return grants;
  },
  access,
  readiness,
  // The registry is opened further down; this runs only when the owner's view is read.
  recorded: (integration) => recordedToolStartup(registry, integration),
  catalog: (integration) =>
    // The server adds the private memory transport to this same object once it starts: its tools stay out of every other list.
    listedTools(tools, integrations, integration, (messaging as { memoryIntegration?: AgentIntegration }).memoryIntegration).map((t) => ({
      ...t,
      requiredTrust: (tools.get(t.name) as AgentTool).requiredTrust,
    })),
};
const toolDeps = {
  messenger,
  view: new SessionView(integrations, projects, access),
  integrations,
  policy: () => policy.get(),
  readiness: (sessions: ReadinessSubject[]) => readinessOf(readinessDeps, sessions),
  // A session that could offer a task now: the designated write's own checks, read for this very call. A plain
  // read: listing sessions records no sighting of the Leader and settles nothing.
  seesPeerReadiness: (call: ToolCall) => workClaims.couldAct(callerOf(call), "offer"),
};
const tools = new AgentTools()
  .register(whoamiTool)
  .register(listSessionsTool(toolDeps))
  .register(sendMessageTool(toolDeps))
  .register(getRepliesTool(toolDeps))
  .register(publishPlanTool(db, () => engine.emit("change")));
// Shared Working State: agents claim tasks in their own project, under the owner's per-project setting
// (docs/working-state-claiming.md). The server's owner routes use the same instances, so an owner edit and its
// effects on claims commit together.
const workingState = new WorkingState(db);
// Uncached: a decision reads the project boundary as it is now. The claims and the guidelines place a session with
// this one function, so both see the same project for it.
const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
const hierarchy = hierarchyRelation(ledgerOwners(db, TRANSCRIPT_AGENTS));
const workClaims = new WorkClaims(db, workingState, {
  scopeIdentity: (project) => nativeRoot(projects, project),
  scopeProject: (folder) => (folder ? (projects.contactPlacement(folder)?.project?.id ?? null) : null),
  access,
  projectOf,
  // For the owner's approval of a request, or designation of a session: the session as its integration sees it now.
  // A check that couldn't be made now is reported as that, not as a verdict on the session.
  sessionNow: async (principal, integration) => {
    const sessions = integrations.get(integration)?.sessions;
    const eligible = sessions ? await sessions.eligibility(principal.sessionId) : null;
    if (eligible?.ok) return { workspace: eligible.session.workspace };
    return isUnavailable(eligible) ? { unavailable: true } : null;
  },
  // For the owner's picker of sessions to designate: what each integration's session source lists now, as the
  // session view reads it for list_sessions (src/messaging/session-view.ts). Those sources are guarded, so no
  // subordinate session is listed. An integration that can't list now offers none; designate checks the one chosen.
  sessionsListed: async () => {
    const listed = [];
    for (const integration of integrations.all()) {
      try {
        for (const s of (await integration.sessions?.list?.()) ?? []) if (s.agent === integration.id) listed.push(s);
      } catch {}
    }
    return listed;
  },
  // For a leader's offer: messaging's own contact rules, read from messaging's records. Nothing is sent or approved.
  contact: new Contact({
    integrations,
    records: { projects, access, exchanges: messenger.exchanges, journal: messenger.journal },
    policy: () => policy.get(),
  }),
  // For a review: whether the reviewer owns, or works for, a session that held the task, as the ledger's session
  // hierarchy records it now. The same record messaging reads (src/messaging/integrations/index.ts).
  related: (a, b) => (sameGrokConversation(a, b) ? "related" : hierarchy(a, b)),
  team: teamRuns,
  onChange: () => engine.emit("change"),
});
// A turn reserved by an engine that stopped before its handoff was recorded is settled from the journal.
teamRuns.reconcile();
// Team wake-ups (docs/team.md): Agent Connector's own short notices that tell a session to call list_tasks. The
// messenger's sender for them is taken here, once, and held by this module alone. A wake-up an earlier engine left
// in the middle of its send is recorded as uncertain now, and is never sent again.
const teamWakes = new TeamWakes(db, {
  runs: teamRuns,
  integrations,
  access,
  projectOf,
  send: messenger.engineSender("team-wakes"),
  messageState: (id) => messenger.journal.get(id)?.state ?? null,
  onChange: () => engine.emit("change"),
});
teamWakes.reconcile();
// Guidelines: the owner's advice to the agents in a project (docs/working-state-teams.md §8). A store of its own:
// the claims never read it, and list_tasks is given only a version number to show.
const workGuidelines = new WorkGuidelines(db, { access, projectOf, onChange: () => engine.emit("change") });
projects.onUnregister = (project) => {
  workClaims.suspendProject(project);
  queueMicrotask(() => engine.emit("change"));
};
// The caller's own list_tasks read answers its wake-ups: only that tool is watched, and its answer is untouched.
for (const tool of workingStateTools(workClaims, workGuidelines)) tools.register(tool.name === "list_tasks" ? teamWakes.watching(tool) : tool);
tools.register(guidelinesTool(workGuidelines));
const sessionMemory = new SessionMemory(
  db,
  () => engine.emit("change"),
  () =>
    integrations.all().flatMap((i) => {
      if (!i.projectTrust || !i.identity?.acceptsSessionBinding || !i.sessions || !PROJECT_MEMORY_TOOLS.every((name) => toolAllowed(i, name))) return [];
      const { profile, recipient } = i.projectTrust;
      return [{ agent: i.id, name: i.name ?? i.id, profile, recipient }];
    }),
);
for (const tool of sessionMemory.tools()) tools.register(tool);
// Workstreams: the owner's organization of tasks and top sessions in the Workbench
// (docs/workbench-workstreams-and-board-transition.md). A store of its own, for display: no tool is registered for it,
// and nothing that authorizes, bills, messages or claims reads it. A project id is checked by strict resolution, and
// a session's standing is the ledger's session hierarchy, read at each write. A checkout is verified with the same
// strict placement and the folder identities project consent uses: a volume is qualified outside a write only.
const workstreams = new Workstreams(db, {
  projects,
  sessions: sessionStanding(db, ledgerOwners(db, TRANSCRIPT_AGENTS), integrations),
  checkouts: checkouts({ projects, identify: (path) => directoryId(path, !db.isTransaction) }),
  onChange: () => engine.emit("change"),
});
const grants = new Grants();
const bindLimiter = new BindLimiter();
let reads: ReturnType<typeof createWorkbenchClaudeReads> | undefined;
// Expired grants and empty rate windows go on a timer, not only when presented again.
setInterval(() => {
  grants.sweep();
  readiness.sweep();
  bindLimiter.sweep();
  workClaims.sweep();
  teamRuns.reconcile();
  workGuidelines.sweep();
  // A reservation holds only while its session could still claim: each pass reads that from the integrations.
  workClaims.sweepOffers().catch((error) => console.error(`[working-state] offers housekeeping failed: ${(error as Error).message}`));
}, GRANT_SWEEP_MS).unref();
let agentKey = ensureAgentKey(config.dataDir);
const messaging = {
  policy,
  readiness,
  // Each agent's furthest startup phase, summarised in the Capability Registry. Information only: nothing that
  // decides a bind or a call reads it, and no session is named there.
  readinessReported: (integration: string) => toolStartups.note(integration, readiness.furthest(integration)),
  readinessView: () => readinessView(readinessDeps),
  grants,
  access,
  bindLimiter,
  projects,
  tools,
  messenger,
  agentKey: () => agentKey,
  // "Reset agent access": a new agent key, and every grant ends; relays then can't bind with the old key.
  resetAgentKey: () => {
    agentKey = rotateAgentKey(config.dataDir);
    grants.revokeAll();
    readiness.clear();
    reads?.admission.reset();
    reads?.claudeReadPilot.close();
  },
  onAccessRevoked: (subject: AccessSubject) => {
    readiness.revoke(subject);
    reads?.admission.revokeSubject(subject);
    reads?.claudeReadPilot.revokeSubject(subject);
    // The revocation ended the subject's task claims in storage; the board shows it.
    engine.emit("change");
  },
};
const quotas = new Quotas(
  [claudeQuota(), codexQuota(), grokQuota(), grokBotQuota(), deepseekQuota(), antigravityQuota(join(config.dataDir, "antigravity-channel"))],
  config.dataDir,
);
// The Provider Capability Registry (docs/provider-capability-registry.md): information only. A failure here never
// stops a quota reading from being shown.
const registry = new Registry(db);
try {
  seedAgents(registry, TRANSCRIPT_AGENTS);
} catch (error) {
  console.error("[registry]", error);
}
const toolStartups = toolStartupFeed(registry);
quotas.on("reading", (reading: QuotaReading) => {
  try {
    observeReading(registry, reading);
  } catch (error) {
    console.error("[registry]", error);
  }
});

// The port first: an engine that can't have it (one is already running) stops
// before it reads a log, polls the ledger, or tells a plugin it's watching.
const deployment = workbenchReadDeployment(config.dataDir, process.argv.slice(2));
// Sessions the owner can open from Settings: a launcher per integration that has one, the page asks for the list.
// Environment-driven discovery below can only open the isolated launcher.
const grokProfiles =
  process.platform === "win32"
    ? await grokLaunchers(
        { access, executable: grokLaunchExecutable(), dataDir: config.dataDir, db, integrations, requests, changed: () => engine.emit("change") },
        registry,
      )
    : undefined;
const launchers = grokProfiles ? [grokProfiles.isolated, grokProfiles.local] : [];
const server = startServer({
  launchers,
  nativeReleases: grokProfiles?.releases,
  boundServer: endpoint,
  externalShutdown: true,
  startClaudeReads: deployment ? () => (reads = createWorkbenchClaudeReads({ db, dataDir: config.dataDir, tools, access, deployment })) : undefined,
  db,
  integrations,
  engine,
  requests,
  webDir,
  dataDir: config.dataDir,
  port: config.port,
  quotas,
  registry,
  messaging,
  sessionMemory,
  workingState,
  workClaims,
  teamRuns,
  teamWakes,
  workGuidelines,
  workstreams,
  workbenchKey: ensureWorkbenchKey(config.dataDir),
});
process.once("exit", () => directoryLock.close());

// Started by the Agent Connector app (app/engine.mjs), the engine has a channel
// to it, and stops when told to or when the app is gone. Every connection is
// dropped first: server.close() alone would wait for the hooks held open, for
// hours. A dropped hook ends with no answer, never an allow or a deny, and
// its agent asks in its own window. The exit handler then removes server.json,
// only while it's still this process's. Run on its own (npm start), there is
// no channel and none of this happens.
let stopDiagnostics: (() => Promise<void>) | undefined;
installEngineShutdown(server, () =>
  drainEngineTasks(
    () => stopDiagnostics?.(),
    () => reads?.shutdown(),
    async () => {
      await Promise.all([...launchers.map((launcher) => launcher.shutdown()), grokProfiles?.releases.active()?.shutdown()]);
    },
  ),
);
finishStartup();
if (process.platform === "win32") stopDiagnostics = watchClients(db, clientAdapters);
// No environment-driven launch before the app shutdown handlers own cleanup.
const grokWorkspace = process.env.AGENT_CONNECTOR_GROK_ACP_WORKSPACE;
if (grokProfiles && grokWorkspace && process.env.AGENT_CONNECTOR_GROK_ACP_EXE) {
  void grokProfiles.isolated.open(grokWorkspace).catch((error) => console.error("[managed Grok]", error.message));
}
console.log(`Workbench: http://127.0.0.1:${config.port} (to sign a browser in: npm run open, or the app's tray: Open in browser)`);
const relay = superviseRelay(config.dataDir, config.relayPort);
server.once("close", relay.stop);
begin();

function begin() {
  // The ledger's upkeep: old file-change records out, the write-ahead log emptied. At start, then daily.
  const tidy = () => {
    try {
      const { removed, logPages } = tidyLedger(db);
      console.log(`[ledger] tidied: ${removed} old file-change record(s) dropped, ${logPages < 0 ? "log busy, emptied next time" : "log emptied"}`);
      const plans = prunePlanReports(db);
      if (plans) console.log(`[plans] retention: ${plans} old published plan(s) removed`);
      const kept = messenger.retain();
      if (kept.cleared || kept.removed) console.log(`[messages] retention: text cleared from ${kept.cleared}, ${kept.removed} old message(s) removed`);
    } catch (error: any) {
      console.error(`[ledger] couldn't tidy: ${error?.message ?? error}`);
    }
  };
  tidy();
  setInterval(tidy, 24 * 60 * 60 * 1000).unref();

  // Each turn, saved at its start and closed with how it ended (turn-records.ts), and what each live turn changes
  // in its workspace (snapshots before and after). The records decide which marks begin and end a turn, and the
  // file-change tracker is told of each by the turn's session and start, so the two always mean the same turn.
  const turnRecords = new TurnRecords(db, {
    evidence(session) {
      const split = session.indexOf(":");
      return integrations.get(session.slice(0, split))?.turnEvidence?.(session.slice(split + 1)) ?? "unknown";
    },
  });
  const turnChanges = new TurnChanges(db, engine, config.dataDir);
  const turnMoved = (move: TurnMove) => {
    if (move.endedAt === null) turnChanges.begin(move.session, move.startedAt);
    else if (move.endedAt === move.startedAt) turnChanges.drop(move.session, move.startedAt);
    else turnChanges.end(move.session, move.startedAt, move.endedAt);
  };
  engine.on("turn", (e) => {
    // Inside the engine's read of a log: a failure here must not stop the log from being read.
    try {
      // A mark with no time of its own is not a record's to place: the tracker takes it as it always has.
      if (e.at === undefined) turnChanges.onTurn(e);
      else for (const move of turnRecords.onTurn(e)) turnMoved(move);
    } catch (error) {
      logOnce("turns:record", "[turns] couldn't record a turn mark", error);
    }
  });
  // A turn whose process or thread is gone, with no end in its log, is closed soon after (never on a timer's
  // guess), and its file changes are measured then.
  const reconcileTurns = () => turnRecords.reconcile(turnMoved);
  setInterval(() => void reconcileTurns().catch((error) => logOnce("turns:reconcile", "[turns] couldn't check the open turns", error)), 20_000).unref();

  const t0 = Date.now();
  const found = engine.discover();
  const read = engine.poll();
  console.log(`[engine] ${found} new files, ${read} read in ${Date.now() - t0} ms`);
  // Workstreams: sessions in a bound checkout are placed as their records are read, whether or not a page is open.
  // Every session once after the start, then exactly the sessions each pass stored records for, by the keys the
  // engine names: when their records were read, never the times the records carry. A look that fails is made again.
  const lookAtCheckouts = (read: readonly string[] = []) => {
    try {
      workstreams.observe(read);
    } catch (error) {
      logOnce("workstreams:look", "[workstreams] couldn't look at the sessions' checkouts", error);
    }
  };
  setTimeout(lookAtCheckouts, 3000);
  engine.on("sessions", lookAtCheckouts);
  setInterval(() => {
    engine.poll();
  }, config.pollMs);
  // The delivery follower: settles messages from the recipients' own evidence; at start it reconciles
  // whatever a previous run left unsettled, never resending (docs/stage-7-design.md §7.6).
  messenger.retryCleanup();
  const followed = messenger.follow();
  if (followed) console.log(`[messages] reconciled ${followed} message(s) left from before`);
  // Pull replies (docs/pull-replies-design.md): a reply waiting for get_replies goes natively once its
  // requester's turn is over. One pass at a time; a failed pass is simply tried again.
  const followPulls = () => void messenger.followPulls().catch((error) => logOnce("messages:pull-fallback", "[messages] pull fallback pass failed", error));
  // Team wake-ups: with no team run anywhere a pass is one read and nothing else.
  const wake = () => void teamWakes.tick().catch((error) => logOnce("team:wakes", "[team] a wake-up pass failed", error));
  setInterval(() => {
    messenger.follow();
    followPulls();
    wake();
  }, 3000).unref();
  // Antigravity's usage isn't in log lines: copied from its conversation files when they change.
  const antigravityRead = new Map<string, string>();
  const readAntigravity = () => {
    if (importAntigravityUsage(db, antigravityRead)) engine.emit("change");
  };
  readAntigravity();
  setInterval(readAntigravity, 10_000).unref();
  setInterval(() => {
    if (engine.discover()) engine.poll();
  }, config.discoverMs);

  // DeepSeek Harness's approvals and questions, through its plugin's asks/ folder.
  const deepseekAsks = new DeepSeekAsks(dshChannelDir(), requests);
  setInterval(() => deepseekAsks.tick(), 500).unref();
  // Codex's questions (request_user_input_async), read from its session logs.
  const codexQuestions = new CodexQuestions(db, requests);
  setInterval(() => codexQuestions.tick(), 1500).unref();
  // Each reader keeps its own pace; this only says when to look.
  const readQuotas = () => quotas.refresh().catch((error) => console.error("[quotas]", error));
  setTimeout(readQuotas, 3000);
  setInterval(readQuotas, 30_000);
}
