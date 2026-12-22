// Runs a real Unified client with the launcher's own environment and flags
// against a scripted model on 127.0.0.1. The home, key and files are generated.
// No login or provider account. This cannot prove hosted behavior.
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
import { trialConfig } from "../../src/grok-native-policy.ts";
import { privateEnvironment } from "../../src/grok-native-process.ts";
import { spawnGrokClient, stopManagedGrokChild } from "../../src/grok-process.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";

/** Built-in tools this build still offers. The empty tool list has no effect; the reviewed settings removed seven others. */
export const OFFERED_TOOLS = [
  "Await",
  "CallMcpTool",
  "Delete",
  "EditNotebook",
  "FetchMcpResource",
  "GetMcpTools",
  "Glob",
  "Grep",
  "ListMcpResources",
  "Read",
  "Shell",
  "StrReplace",
  "SwitchMode",
  "TodoWrite",
  "Write",
];

const text = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => c?.text ?? "").join("\n") : "");

/** Name one model request by its content. Anything unfamiliar is an error, never a guess. */
export function classify(body, prompt, alsoOffered = []) {
  assert.equal(body.model, LOCAL_MODEL, "Unexpected model");
  assert.ok(Array.isArray(body.messages) && body.messages.length, "Request without messages");
  const tools = (body.tools ?? []).map((t) => t.function?.name).sort();
  const system = text(body.messages[0].content);
  const mentions = body.messages.some((m) => m.role === "user" && text(m.content).includes(prompt));
  if (tools.length === 1 && tools[0] === "session_title" && system.startsWith("You are tasked with generating the session title.")) return "title";
  if (!tools.length && system.startsWith("Write an ultra-short dashboard line")) return "summary";
  assert.deepEqual(
    tools.filter((name) => !alsoOffered.includes(name)),
    OFFERED_TOOLS,
    "The offered tools changed",
  );
  assert.ok(mentions && system.startsWith("You are an AI coding assistant, powered by Grok."), "Unrecognized turn request");
  return "turn";
}

export function stream(res) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta, finish_reason = null) =>
    res.write(
      "data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", model: LOCAL_MODEL, created: 1, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n",
    );
  return {
    send,
    finish(reason = "stop") {
      send({}, reason);
      res.end("data: [DONE]\n\n");
    },
  };
}

export async function qualifiedExecutable(path) {
  assert.ok(process.platform === "win32" && path && isAbsolute(path), "Pass the absolute path to the qualified Windows executable.");
  assert.equal(await fileSha256(path), GROK_BUILD.sha256, "Unexpected build.");
  return path;
}

/**
 * Start one client and one session, send one prompt and stop everything.
 * `inspect` looks at the files after the client has stopped. `model` answers each classified request. `notice` sees ACP frames and may answer a permission request.
 */
export async function onePrompt(executable, { prompt, settings = trialConfig, servers = () => [], alsoOffered, omit = [], inspect = () => {}, files = () => {}, model, notice = () => {}, promptMs }) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-local-"));
  const [home, workspace, job, outside] = ["home", "workspace", "job", "outside"].map((d) => join(root, d));
  for (const d of [join(home, ".grok"), workspace, job, outside]) mkdirSync(d, { recursive: true });
  const folders = { workspace, outside };
  files(folders);
  const key = randomUUID();
  const errors = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      assert.equal(req.headers.authorization, "Bearer " + key, "Unexpected credential");
      if (req.method === "GET" && req.url === "/v1/models")
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: LOCAL_MODEL, object: "model" }] }));
      assert.equal(req.method + " " + req.url, "POST /v1/chat/completions", "Unexpected request");
      const body = JSON.parse(raw);
      model({ kind: classify(body, prompt, alsoOffered), body, raw, req, res, folders });
    } catch (error) {
      // Aborted uploads end here too. Any of them fails the run.
      errors.push(error);
      res.destroy();
    }
  });
  let child;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port + "/v1";
    // The reviewed settings, plus only what routes the client to this server.
    writeFileSync(
      join(home, ".grok", "config.toml"),
      settings.replace("[models]\n", `[models]\ndefault="${LOCAL_MODEL}"\n`) +
        `[model.${LOCAL_MODEL}]\nmodel="${LOCAL_MODEL}"\nbase_url="${url}"\napi_backend="chat_completions"\nenv_key="FIXTURE_KEY"\n`,
    );
    const env = { ...privateEnvironment(home, job), FIXTURE_KEY: key, XAI_API_KEY: key, GROK_MODELS_BASE_URL: url, GROK_XAI_API_BASE_URL: url };
    for (const name of omit) {
      assert.ok(name in env, "The launcher no longer sets " + name);
      delete env[name];
    }
    child = spawnGrokClient(await prepareLoopbackJob(job, env), executable, ["--tools", "", ...grokStdioArguments(LOCAL_MODEL, 1, job)], { cwd: workspace, env });
    child.stdin.on("error", () => {});
    const pending = new Map();
    const write = (frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
    let answer = "";
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const frame = JSON.parse(line);
        if (frame.id !== undefined && !frame.method) return pending.get(frame.id)?.(frame);
        if (frame.params?.update?.sessionUpdate === "agent_message_chunk") answer += text([frame.params.update.content]);
        const result = notice(frame, folders);
        if (frame.id !== undefined) write(result ? { id: frame.id, result } : { id: frame.id, error: { code: -32601, message: "Unavailable" } });
      } catch (error) {
        errors.push(error);
      }
    });
    const call = (id, method, params, ms) => {
      const reply = new Promise((resolve) => pending.set(id, resolve));
      write({ id, method, params });
      return Promise.race([reply, wait(ms, undefined, { ref: false })]);
    };
    const started = await call(1, "initialize", { protocolVersion: 1, clientInfo: { name: "local-check", version: "1" }, clientCapabilities: {} }, 40_000);
    assert.equal(started?.result?.protocolVersion, 1, "The client did not initialize. Close other heavy programs and repeat.");
    const opened = await call(2, "session/new", { cwd: workspace, mcpServers: servers(folders) }, 40_000);
    const sessionId = opened?.result?.sessionId;
    assert.ok(sessionId, "The client did not open a session. Close other heavy programs and repeat.");
    const done = await call(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }], _meta: { promptId: randomUUID() } }, promptMs);
    await wait(2_000); // Late and background requests still count.
    if (errors.length) throw errors[0];
    return { outcome: done ? (done.result?.stopReason ?? "error " + done.error?.code) : "no result", answer };
  } finally {
    server.closeAllConnections();
    server.close();
    // A failed stop throws and leaves the folder for inspection.
    if (child) await stopManagedGrokChild(child);
    inspect(folders);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** A few at a time. More would measure the computer instead of the client. */
export async function runCases(cases, run, workers = 3) {
  const results = [];
  const queue = cases.entries();
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (const [i, c] of queue) results[i] = await run(c);
    }),
  );
  return results;
}
