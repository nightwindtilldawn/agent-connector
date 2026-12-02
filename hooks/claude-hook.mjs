#!/usr/bin/env node
// Agent Connector's permission hook, for Claude Code and Codex (one layout,
// one reply). The agent runs it for a PermissionRequest and passes the request
// on stdin; it hands the request to the Agent Connector engine and prints the
// user's answer from the workbench. The last argument names the agent.
//
// It never blocks Claude Code: if the engine is not running, or anything goes
// wrong, it prints nothing and exits 0, and Claude Code asks in its terminal
// as usual. Plain JavaScript with no imports from the project, so it starts fast.
// Each run leaves one line in hook.log (in the data folder) saying how it ended.
//
// Usage (as written into ~/.claude/settings.json or ~/.codex/hooks.json):
//   node "<path>/hooks/claude-hook.mjs" --permission-hook claude|codex
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { homedir } from "node:os";

const started = Date.now();
const dataDir = process.env.AGENT_CONNECTOR_DATA ?? join(process.env.LOCALAPPDATA ?? homedir(), "agent-connector");
const logFile = join(dataDir, "hook.log");
let tool = "?";
const flagAt = process.argv.indexOf("--permission-hook");
const agent = /^(claude|codex)$/.test(process.argv[flagAt + 1] ?? "") ? process.argv[flagAt + 1] : "claude";

function log(outcome) {
  try {
    // Keep the log small: start over past 256 KB.
    if (statSync(logFile, { throwIfNoEntry: false })?.size > 256 * 1024) writeFileSync(logFile, "");
    const line = `${new Date().toISOString()} ${agent} pid=${process.pid} ppid=${process.ppid} tool=${tool} ${outcome} after ${Date.now() - started}ms\n`;
    appendFileSync(logFile, line);
  } catch {}
}

function quit(outcome) {
  log(outcome);
  process.exit(0);
}
process.on("uncaughtException", (e) => quit(`error: ${e?.message ?? e}`));
process.on("SIGTERM", () => quit("stopped by SIGTERM"));
process.on("SIGINT", () => quit("stopped by SIGINT"));

let server;
try {
  server = JSON.parse(readFileSync(join(dataDir, "server.json"), "utf8"));
} catch {
  quit("engine not running"); // the engine has never run, or is not running
}

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const body = Buffer.concat(chunks);
  try {
    tool = JSON.parse(body.toString("utf8")).tool_name ?? "?";
  } catch {}
  const req = request(
    {
      host: "127.0.0.1",
      port: server.port,
      path: `/api/hook/${agent}/permission`,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hook-key": server.hookKey,
        // An engine started before the hook key (Stage 7 milestone 2) still checks its old token: only until it restarts.
        ...(typeof server.token === "string" && !server.hookKey ? { "x-agent-connector": server.token } : {}),
        "content-length": body.length,
      },
    },
    (res) => {
      const out = [];
      res.on("data", (c) => out.push(c));
      res.on("end", () => {
        const text = Buffer.concat(out).toString("utf8").trim();
        if (res.statusCode === 200 && text) {
          process.stdout.write(text, () => quit(`answered: ${text.match(/"behavior":"(\w+)"/)?.[1] ?? "?"}`));
        } else quit(`no answer (HTTP ${res.statusCode})`);
      });
    },
  );
  req.on("error", (e) => quit(`engine unreachable: ${e.code ?? e.message}`));
  req.end(body);
});

// If Claude Code stops waiting (the user answered in the terminal), the shell
// it started this hook from goes away. On Windows that does not end this
// process, so watch the parent and leave with it; the engine then drops the card.
const parent = process.ppid;
setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch (e) {
    if (e?.code !== "EPERM") quit(`parent ${parent} gone`);
  }
}, 1000);
