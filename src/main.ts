// Starts the engine and the workbench server.
import { join, resolve } from "node:path";
import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { Engine } from "./engine.ts";
import { startServer } from "./server.ts";
import { Requests } from "./requests.ts";
import { logToFile } from "./log-file.ts";
import { claude } from "./agents/claude.ts";
import { codex } from "./agents/codex.ts";
import { grok } from "./agents/grok.ts";
import { deepseek } from "./agents/deepseek.ts";
import { ClaudeChannel } from "./claude-channel.ts";
import { channelDir } from "./plugin-install.ts";
import { dshChannelDir } from "./dsh-plugin-install.ts";
import { DeepSeekAsks } from "./deepseek-asks.ts";
import { CodexQuestions } from "./agents/codex-questions.ts";
import { TurnChanges } from "./turn-changes.ts";
import { Quotas } from "./quotas.ts";
import { claudeQuota } from "./agents/claude-quota.ts";
import { codexQuota } from "./agents/codex-quota.ts";
import { grokQuota } from "./agents/grok-quota.ts";
import { grokBotQuota } from "./agents/grok-bot.ts";
import { deepseekQuota } from "./agents/deepseek-quota.ts";

logToFile(config.dataDir);
const db = openDb(join(config.dataDir, "ledger.db"));
const engine = new Engine(db, [claude, codex, grok, deepseek]);

// What each live turn changes in its workspace (snapshots before and after).
const turnChanges = new TurnChanges(db, engine, config.dataDir);
engine.on("turn", (e) => turnChanges.onTurn(e));

const t0 = Date.now();
const found = engine.discover();
const read = engine.poll();
console.log(`[engine] ${found} new files, ${read} read in ${Date.now() - t0} ms`);

setInterval(() => engine.poll(), config.pollMs);
setInterval(() => {
  if (engine.discover()) engine.poll();
}, config.discoverMs);

const webDir = resolve(import.meta.dirname, "..", "dist", "web");
const requests = new Requests();
const channel = new ClaudeChannel(channelDir());
const deepseekChannel = new ClaudeChannel(dshChannelDir());
// DeepSeek Harness's approvals and questions, through its plugin's asks/ folder.
const deepseekAsks = new DeepSeekAsks(dshChannelDir(), requests);
setInterval(() => deepseekAsks.tick(), 500).unref();
// Codex's questions (request_user_input_async), read from its session logs.
const codexQuestions = new CodexQuestions(db, requests);
setInterval(() => codexQuestions.tick(), 1500).unref();
// Each reader keeps its own pace; this only says when to look.
const quotas = new Quotas([claudeQuota(), codexQuota(), grokQuota(), grokBotQuota(), deepseekQuota()], config.dataDir);
const readQuotas = () => quotas.refresh().catch((error) => console.error("[quotas]", error));
setTimeout(readQuotas, 3000);
setInterval(readQuotas, 30_000);
const server = startServer({ db, engine, requests, webDir, dataDir: config.dataDir, port: config.port, channel, deepseekChannel, quotas });
server.on("listening", () => console.log(`Workbench: http://127.0.0.1:${config.port}`));
server.on("error", (error: any) => {
  console.error(error.code === "EADDRINUSE" ? `Port ${config.port} is in use. Set AGENT_CONNECTOR_PORT to another port.` : error);
  process.exit(1);
});
