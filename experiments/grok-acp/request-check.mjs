// Counts the model requests one ACP prompt causes, including after failures.
// Runs a real Unified client with the launcher's own environment and flags, a
// throwaway home, a generated key and a scripted server on 127.0.0.1. No login
// or provider account. The custom local model cannot prove hosted behavior.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { grokStdioArguments, LOCAL_MODEL, prepareLoopbackJob } from "../../src/grok-loopback.ts";
import { GROK_BUILD } from "../../src/grok-managed.ts";
import { trialConfig, trialPrompt, trialReply } from "../../src/grok-native-policy.ts";
import { privateEnvironment } from "../../src/grok-native-process.ts";
import { spawnGrokClient, stopManagedGrokChild } from "../../src/grok-process.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";

const executable = process.argv[2];
assert.ok(process.platform === "win32" && executable && isAbsolute(executable), "Pass the absolute path to the qualified Windows executable.");
assert.equal(await fileSha256(executable), GROK_BUILD.sha256, "Unexpected build.");

const SWITCHES = ["GROK_TURN_TRANSIENT_RETRY", "GROK_TURN_SUMMARY"];
const PROMPT_MS = 16_000; // The unfixed client repeats at about 2 and 10 seconds.
const SETTLE_MS = 2_000;

function respond(failure, req, res) {
  if (failure === "error") return res.writeHead(500, { "content-type": "application/json" }).end('{"error":{"message":"fixture"}}');
  if (failure === "limit") return res.writeHead(429, { "content-type": "application/json", "retry-after": "1" }).end('{"error":{"message":"fixture"}}');
  if (failure === "drop") return req.socket.destroy();
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta, finish_reason) =>
    res.write(
      "data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", model: LOCAL_MODEL, created: 1, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n",
    );
  if (failure === "cut") {
    send({ role: "assistant", content: "AC_" }, null);
    return setTimeout(() => req.socket.destroy(), 200);
  }
  send({ role: "assistant", content: trialReply }, null);
  send({}, "stop");
  res.end("data: [DONE]\n\n");
}

async function exchange(failure, switches) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-requests-"));
  const [home, workspace, job] = ["home", "workspace", "job"].map((d) => join(root, d));
  for (const d of [join(home, ".grok"), workspace, job]) mkdirSync(d, { recursive: true });
  const seen = { prompt: 0, title: 0, other: 0, tools: 0 };
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.method === "GET" && req.url === "/v1/models")
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: LOCAL_MODEL, object: "model" }] }));
      const tools = JSON.parse(body).tools ?? [];
      // Titles offer one named tool, turns the ordinary set and summaries none.
      if (tools.length === 1 && tools[0].function?.name === "session_title") seen.title++;
      else if (tools.length) {
        seen.prompt++;
        seen.tools = tools.length;
      } else seen.other++;
      respond(failure, req, res);
    } catch {
      res.destroy();
    }
  });
  let child;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port + "/v1";
    // The reviewed retry file, then only what routes the client to this server.
    writeFileSync(
      join(home, ".grok", "config.toml"),
      trialConfig + `default="${LOCAL_MODEL}"\n[model.${LOCAL_MODEL}]\nmodel="${LOCAL_MODEL}"\nbase_url="${url}"\napi_backend="chat_completions"\nenv_key="FIXTURE_KEY"\n`,
    );
    const key = randomUUID();
    const env = { ...privateEnvironment(home, job), FIXTURE_KEY: key, XAI_API_KEY: key, GROK_MODELS_BASE_URL: url, GROK_XAI_API_BASE_URL: url };
    if (!switches) for (const name of SWITCHES) delete env[name];
    const helper = await prepareLoopbackJob(job, env);
    child = spawnGrokClient(helper, executable, ["--tools", "", ...grokStdioArguments(LOCAL_MODEL, 1, job)], { cwd: workspace, env });
    child.stdin.on("error", () => {});
    const pending = new Map();
    const write = (frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
    createInterface({ input: child.stdout }).on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.id === undefined) return;
      if (frame.method) write({ id: frame.id, error: { code: -32601, message: "Unavailable" } });
      else pending.get(frame.id)?.(frame);
    });
    const call = (id, method, params, ms) => {
      const reply = new Promise((resolve) => pending.set(id, resolve));
      write({ id, method, params });
      return Promise.race([reply, wait(ms, undefined, { ref: false })]);
    };
    const started = await call(1, "initialize", { protocolVersion: 1, clientInfo: { name: "request-check", version: "1" }, clientCapabilities: {} }, 20_000);
    assert.equal(started?.result?.protocolVersion, 1, "The client did not initialize.");
    const opened = await call(2, "session/new", { cwd: workspace, mcpServers: [] }, 20_000);
    const sessionId = opened?.result?.sessionId;
    assert.ok(sessionId, "The client did not open a session.");
    assert.deepEqual(seen, { prompt: 0, title: 0, other: 0, tools: 0 }, "Unexpected model request before the prompt");
    const params = { sessionId, prompt: [{ type: "text", text: trialPrompt }], _meta: { promptId: randomUUID() } };
    const done = await call(3, "session/prompt", params, PROMPT_MS);
    await wait(SETTLE_MS);
    return { failure, switches, ...seen, outcome: done ? (done.result?.stopReason ?? "error " + done.error?.code) : "no result in 16 s" };
  } finally {
    server.closeAllConnections();
    server.close();
    // A failed stop throws and leaves the folder for inspection.
    if (child) await stopManagedGrokChild(child);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const failures = ["none", "error", "limit", "drop", "cut"];
// Controls without the switches show that this check can see a repeat.
const cases = [...failures.map((f) => [f, true]), ...["none", "error", "drop", "cut"].map((f) => [f, false])];
const results = [];
const queue = cases.entries();
const worker = async () => {
  for (const [i, [failure, switches]] of queue) results[i] = await exchange(failure, switches);
};
await Promise.all([worker(), worker(), worker(), worker()]);
console.table(results);
for (const r of results) {
  if (r.switches) assert.deepEqual([r.prompt, r.other], [1, 0], "More than one request for a single prompt: " + r.failure);
  else if (r.failure === "none") assert.equal(r.other, 1, "The control no longer sends a turn summary. Review this check.");
  else assert.ok(r.prompt > 1, "The control no longer repeats. Review this check.");
}
console.log("One request per prompt with the launcher's environment. The session title is a separate request.");
