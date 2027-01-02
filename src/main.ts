// Starts the engine and the workbench server.
import { join, resolve } from "node:path";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { alive, readServerFile } from "../app/engine.mjs";
import { config } from "./config.ts";
import { cursorLogUsage } from "./agents/grok-token-ring.ts";
import { composeEngine, watchTurns } from "./compose.ts";
import { needsBillingUpgrade, tidyLedger } from "./db.ts";
import { grokLaunchExecutable } from "./grok-build.ts";
import { grokLaunchers } from "./grok-profiles.ts";
import { drainEngineTasks, guardEngineStartup, installEngineShutdown } from "./engine-shutdown.ts";
import { startServer } from "./server.ts";
import { runningEngine } from "./server-file.ts";
import { Requests } from "./requests.ts";
import { logToFile } from "./log-file.ts";
import { TRANSCRIPT_AGENTS } from "./agents/index.ts";
import { watchClients } from "./client-compatibility.ts";
import { clientAdapters } from "./agents/client-adapters.ts";
import { observeReading } from "./registry/feed.ts";
import { superviseRelay } from "./relay/supervisor.ts";
import { AntigravityChannel } from "./antigravity-channel.ts";
import { desktopOnboarding, additionalReleases } from "./desktop-onboarding.ts";
import { antigravityReleases } from "./antigravity-cli.ts";
import { importAntigravityUsage } from "./agents/antigravity-usage.ts";
import { importNativeBuildUsage, type NativeReadings, type NativeBuildAvailability } from "./agents/grok-native-usage.ts";
import { CLOUD_USAGE_SOURCES } from "./agents/cloud-usage-sources.ts";
import { readInWorker } from "./cloud-usage-worker.ts";
import { cloudStateFile, cloudUsageReader } from "./cloud-usage.ts";
import { usageKeyFile } from "./api-routes/usage-key.ts";
import { antigravityQuota } from "./agents/antigravity-quota.ts";
import { ClaudeChannel } from "./claude-channel.ts";
import { channelDir } from "./plugin-install.ts";
import { dshChannelDir } from "./dsh-plugin-install.ts";
import { DeepSeekAsks } from "./deepseek-asks.ts";
import { CodexQuestions } from "./agents/codex-questions.ts";
import { tidyTurns } from "./turn-records.ts";
import { Quotas, type QuotaReading } from "./quotas.ts";
import { claudeQuota } from "./agents/claude-quota.ts";
import { codexQuota } from "./agents/codex-quota.ts";
import { grokQuota } from "./agents/grok-quota.ts";
import { grokBotQuota } from "./agents/grok-bot.ts";
import { deepseekQuota } from "./agents/deepseek-quota.ts";
import { workbenchIntegrations } from "./messaging/integrations/index.ts";
import { GRANT_SWEEP_MS } from "./messaging/grants.ts";
import { prunePlanReports } from "./plan-reports.ts";
import { logOnce } from "./log-once.ts";
import { type RecordedRun, recordRun, SEEN_MS } from "./deployment/engine.ts";
import { closed } from "./deployment/gate.ts";
import { DeploymentsPage } from "./deployment/page.ts";
import { PASS_MS } from "./development/development.ts";
import { tidyDevelopment } from "./development/schema.ts";
import { ensureWorkbenchKey } from "./workbench-auth.ts";
import { createWorkbenchClaudeReads } from "./knowledge/workbench-claude-reads.ts";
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
// A deployment or a restoration that isn't finished: what is in the folder may not belong together (src/deployment/gate.ts).
const shut = closed(config.dataDir);
if (shut) {
  console.error(shut);
  process.exit(1);
}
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
let reads: ReturnType<typeof createWorkbenchClaudeReads> | undefined;
// The engine's parts and how they are wired are in src/compose.ts; what is this computer's own is given here.
// Agent messaging (Stage 7): workbenchIntegrations registers the agents that take part, each with the capabilities it
// has; adding one is a module and a line there (docs/stage-7-design.md §7).
const parts = composeEngine({
  ledger,
  dataDir: config.dataDir,
  teamLimits: config.team,
  agents: TRANSCRIPT_AGENTS,
  integrations: (db) =>
    workbenchIntegrations(db, {
      claude: new ClaudeChannel(channelDir()),
      deepseek: new ClaudeChannel(dshChannelDir()),
      antigravity: new AntigravityChannel(join(config.dataDir, "antigravity-channel"), 60_000),
    }),
  reads: () => reads,
});
const { db, engine, integrations, access, tools, messenger, workstreams, teamWakes, registry, development } = parts;
/** This run in the deployment history, once it is recorded. */
const deployments: { run?: RecordedRun } = {};
const webDir = resolve(import.meta.dirname, "..", "dist", "web");
const requests = new Requests();
setInterval(() => {
  parts.sweep().catch((error) => console.error(`[working-state] offers housekeeping failed: ${(error as Error).message}`));
}, GRANT_SWEEP_MS).unref();
const quotas = new Quotas(
  [claudeQuota(), codexQuota(), grokQuota(), grokBotQuota(), deepseekQuota(), antigravityQuota(join(config.dataDir, "antigravity-channel"))],
  config.dataDir,
);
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
const grokProfiles =
  process.platform === "win32"
    ? await grokLaunchers(
        { access, executable: grokLaunchExecutable(), dataDir: config.dataDir, db, integrations, requests, changed: () => engine.emit("change") },
        registry,
      )
    : undefined;
const launchers = grokProfiles ? [grokProfiles.local] : [];
const agyReleases = grokProfiles
  ? antigravityReleases({ access, db, registry, integrations, requests, dataDir: config.dataDir, changed: () => engine.emit("change") }, registry)
  : undefined;
const guided = agyReleases
  ? additionalReleases(agyReleases, { access, db, registry, integrations, requests, dataDir: config.dataDir, changed: () => engine.emit("change") })
  : undefined;
const nativeReleases = grokProfiles && guided ? [grokProfiles.releases, ...Object.values(guided)] : [];
const closeSetup = guided && process.send ? desktopOnboarding(db, config.dataDir, guided, () => engine.emit("change")) : undefined;
let cursorStatus: NativeBuildAvailability = "absent";
// Usage that providers keep for agents on their own computers. Off until the owner saves a key for it.
const cloudUsage = CLOUD_USAGE_SOURCES.map((source) => ({
  agent: source.agent,
  reader: cloudUsageReader({
    db,
    source,
    stateFile: cloudStateFile(config.dataDir, source.id),
    keyFile: usageKeyFile(config.dataDir),
    read: (known) => readInWorker({ source: source.id, dataDir: config.dataDir, known }),
    changed: () => engine.emit("change"),
  }),
}));
const server = startServer({
  nativeUsage: () => cursorStatus,
  cloudUsage: () => Object.fromEntries(cloudUsage.map(({ agent, reader }) => [agent, reader.view()])),
  ...parts,
  launchers,
  nativeReleases,
  boundServer: endpoint,
  externalShutdown: true,
  deployments: new DeploymentsPage(() => deployments.run, config.dataDir, resolve(import.meta.dirname, "..")),
  startClaudeReads: deployment ? () => (reads = createWorkbenchClaudeReads({ db, dataDir: config.dataDir, tools, access, deployment })) : undefined,
  requests,
  webDir,
  dataDir: config.dataDir,
  port: config.port,
  quotas,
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
    () => closeSetup?.(),
    () => stopDiagnostics?.(),
    () => reads?.shutdown(),
    () => development.close(),
    async () => {
      for (const releases of nativeReleases) releases.stopStarting?.();
      await Promise.all([...launchers.map((launcher) => launcher.shutdown()), ...nativeReleases.map((releases) => releases.active()?.shutdown())]);
    },
  ),
);
finishStartup();
if (process.platform === "win32") stopDiagnostics = watchClients(db, clientAdapters);
// Only owner-approved Team startup runs on desktop readiness. A discovered executable or
// a legacy workspace setting never authorizes opening a session.
const startupLists = process.send ? nativeReleases.filter((list) => list.view().startup?.enabled) : [];
if (startupLists.length) {
  process.once("message", (message) => {
    if (message && typeof message === "object" && "type" in message && message.type === "desktop-ready" && process.connected) {
      for (const releases of startupLists) {
        void releases
          .startOnDesktop?.()
          .catch(() => console.error("Team startup failed. Check Settings."))
          .finally(() => engine.emit("change"));
      }
    }
  });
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
      const settled = tidyDevelopment(db, Date.now());
      if (settled) console.log(`[development] retention: ${settled} record(s) settled long ago removed`);
      if (kept.cleared || kept.removed) console.log(`[messages] retention: text cleared from ${kept.cleared}, ${kept.removed} old message(s) removed`);
    } catch (error: any) {
      console.error(`[ledger] couldn't tidy: ${error?.message ?? error}`);
    }
  };
  tidy();
  setInterval(tidy, 24 * 60 * 60 * 1000).unref();

  // Each turn's record, and what it changes in its workspace.
  const turns = watchTurns(parts);
  setInterval(() => void turns.reconcile().catch((error) => logOnce("turns:reconcile", "[turns] couldn't check the open turns", error)), 20_000).unref();

  const t0 = Date.now();
  const found = engine.discover();
  const read = engine.poll();
  console.log(`[engine] ${found} new files, ${read} read in ${Date.now() - t0} ms`);
  // The turn records' upkeep: only now, since a turn's end may have stood unread in its log until this reading.
  const tidyRecords = () => {
    try {
      const gone = tidyTurns(db);
      if (gone) console.log(`[turns] ${gone} old turn record(s) dropped`);
    } catch (error: any) {
      console.error(`[turns] couldn't tidy the turn records: ${error?.message ?? error}`);
    }
  };
  tidyRecords();
  setInterval(tidyRecords, 24 * 60 * 60 * 1000).unref();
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
  // Development coordination: with no project that has it on, a pass is one read and nothing else. What an earlier run
  // left unfinished is settled first.
  const coordinate = () => void development.pass().catch((error) => logOnce("development:pass", "[development] a pass failed", error));
  void development
    .recover()
    .catch((error) => logOnce("development:recover", "[development] couldn't settle what an earlier run left", error))
    .then(coordinate);
  setInterval(coordinate, PASS_MS).unref();
  // Which version runs, and since when: it has the ledger and answers by now.
  void recordRun(config.dataDir, resolve(import.meta.dirname, "..")).then((run) => {
    deployments.run = run;
    setInterval(run.seen, SEEN_MS).unref();
    process.once("exit", run.stopped);
    engine.emit("change");
  });
  // Antigravity's usage isn't in log lines: copied from its conversation files when they change.
  const antigravityRead = new Map<string, string>();
  const readAntigravity = () => {
    if (importAntigravityUsage(db, antigravityRead)) engine.emit("change");
  };
  readAntigravity();
  setInterval(readAntigravity, 10_000).unref();
  // Host-native Grok Build usage is a whole usage.json document, or a daemon updates.jsonl when that file is absent.
  // Without either, it is what the host logs of each model call.
  const nativeBuildRead: NativeReadings = new Map();
  const hostLog = cursorLogUsage(db);
  const readNativeBuild = () => {
    const logged = hostLog.tick();
    const { written, availability } = importNativeBuildUsage(db, nativeBuildRead, undefined, hostLog);
    const changed = cursorStatus !== availability;
    cursorStatus = availability;
    if (logged || written || changed) engine.emit("change");
  };
  readNativeBuild();
  setInterval(readNativeBuild, 10_000).unref();
  // Each reader keeps its own pace; without a saved key this is one look at a file's time.
  const readCloud = () => {
    for (const { reader } of cloudUsage) void reader.tick();
  };
  readCloud();
  setInterval(readCloud, 10_000).unref();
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
