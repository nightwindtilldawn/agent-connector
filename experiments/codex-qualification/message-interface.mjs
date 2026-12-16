// Generated diagnostics only. No registration, database, real provider, approval UI or connection to a desktop thread.
// Windows: node experiments/codex-qualification/message-interface.mjs [--interactions]
// With --interactions the inventory must match the previously measured raw tool array, including all nested operations.
// Any host request ends the probe. The stop arm holds the first post-call model request open, without an answer.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { codexExecutable } from "../../src/agents/codex-hook-review.ts";
import { CODEX_DISABLED_BUILTINS, CODEX_LOOPBACK_MODEL as model, CodexTaskThread, releaseCodexTask } from "../../src/knowledge/codex-task-launcher.ts";
import { CASE_OPERATIONS } from "../../src/knowledge/case-packet.ts";
import { MEMORY_OBSERVE_OPERATIONS, MEMORY_PUSHED_REFERENCE_OPERATIONS, MEMORY_READ_OPERATIONS } from "../../src/knowledge/memory-operations.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";
import { identifier, refuseHostRequest, script } from "./message-fixture.ts";

const version = "0.177.4";
const sha256 = "1b282960b16ec4295ca060ea1dd3f7db6825f6d4c5f030c8e63fb78ab717c418";
const provider = "ac-generated";
const profiles = { read: MEMORY_READ_OPERATIONS, observe: MEMORY_OBSERVE_OPERATIONS, push: [...CASE_OPERATIONS, ...MEMORY_PUSHED_REFERENCE_OPERATIONS] };
const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 };

function loopback(key, report, fail, stop) {
  return createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${key}` || req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(404).end();
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4000000) throw Error();
      }
      const item = script(report, JSON.parse(body));
      if (item === null) return stop("continued-model-request");
      const id = `resp_${report.modelRequests}`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, usage } },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    } catch {
      res.destroy();
      fail("model");
    }
  });
}

async function run(exe, arm, expected, profile = "read") {
  const dynamicTools = profiles[profile].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const report = { profile, arm, expected, modelRequests: 0, items: [], notifications: [] };
  const root = await realpath(tmpdir());
  const prefix = "ac-codex-interface-";
  const dir = await mkdtemp(join(root, prefix));
  const workspace = join(dir, "workspace");
  const home = join(dir, "home");
  const temp = join(dir, "temp");
  const key = randomUUID();
  const done = Promise.withResolvers();
  const fail = (reason) => done.resolve({ failure: reason });
  const stop = (stoppedAt) => done.resolve({ stoppedAt });
  const server = loopback(key, report, fail, stop);
  // Count authenticated arrivals before reading their bodies. An overlapping retry must not disappear
  // just because shutdown interrupted parsing it, or because the stop already settled the promise.
  let arrivals = 0;
  server.prependListener("request", (req) => {
    if (req.headers.authorization === `Bearer ${key}`) arrivals++;
  });
  let child, closed, timer, result;
  try {
    for (const d of [workspace, home, temp, join(dir, "local"), join(dir, "roaming")]) await mkdir(d);
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const config = [
      `model_provider="${provider}"`,
      `model_providers.${provider}.name="Agent Connector generated loopback"`,
      `model_providers.${provider}.base_url="http://127.0.0.1:${server.address().port}/v1"`,
      `model_providers.${provider}.wire_api="responses"`,
      `model_providers.${provider}.env_key="AC_GENERATED_MODEL_KEY"`,
      `model="${model}"`,
      ...CODEX_DISABLED_BUILTINS,
    ];
    const system = process.env.SystemRoot ?? "C:\\Windows";
    const thread = new CodexTaskThread({ home, workspace, version, model, provider, tools: dynamicTools.map((o) => o.name) });
    if (await fileSha256(exe) !== sha256) throw Error("Different Codex executable.");
    child = spawn(exe, ["app-server", ...config.flatMap((c) => ["-c", c])], {
      cwd: workspace,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        SystemRoot: system,
        PATH: join(system, "System32"),
        CODEX_HOME: home,
        USERPROFILE: dir,
        HOME: dir,
        TEMP: temp,
        TMP: temp,
        LOCALAPPDATA: join(dir, "local"),
        APPDATA: join(dir, "roaming"),
        AC_GENERATED_MODEL_KEY: key,
      },
    });
    closed = new Promise((resolve) => child.once("close", resolve));
    child.once("error", () => fail("spawn"));
    child.stdin.on("error", () => fail("pipe"));
    child.once("close", () => fail("exit"));
    timer = setTimeout(() => fail("deadline"), 30000);
    const write = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
    const pending = [];
    function request(method, params, receive) {
      const id = pending.push(receive);
      write({ id, method, params });
    }
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      try {
        const { id, method, result, params, error } = JSON.parse(line);
        if (id !== undefined && method) {
          report.refused = identifier(method);
          return fail(refuseHostRequest(id, write));
        }
        if (id !== undefined) {
          if (error || !Number.isInteger(id) || !pending[id - 1]) return fail("reply");
          const receive = pending[id - 1];
          pending[id - 1] = null;
          return receive(result);
        }
        if (/user|question|message/i.test(method) && !report.notifications.includes(method)) report.notifications.push(identifier(method));
        if (method === "item/completed") report.items.push(identifier(params.item.type));
        if (thread.notification(method, params)) {
          if (thread.answer !== "DONE" || report.modelRequests !== (arm === "inventory" ? 1 : 2) || arm === "stop") return fail("answer");
          done.resolve({ completed: true });
        }
      } catch (error) {
        fail(error.reason ?? "protocol");
      }
    });
    request("initialize", { clientInfo: { name: "agent-connector", version: "0.1.0" }, capabilities: { experimentalApi: true } }, (init) => {
      thread.initialized(init);
      write({ method: "initialized" });
      request("thread/start", { cwd: workspace, ephemeral: true, sandbox: "read-only", approvalPolicy: "never", environments: [], model, dynamicTools }, (start) => {
        const threadId = thread.threadStarted(start);
        request("turn/start", { threadId, input: [{ type: "text", text: "Generated fixture.", text_elements: [] }] }, (turn) => thread.turnStarted(turn));
      });
    });
    result = await done.promise;
    lines.close();
  } finally {
    clearTimeout(timer);
    const drained = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    if (child) {
      await releaseCodexTask({ pid: child.pid, exited: child.exitCode !== null || child.signalCode !== null, closed, dir, root, prefix });
    } else await rm(dir, { recursive: true, force: true });
    await drained;
  }
  // No stop/completion is reported until releaseCodexTask has confirmed exit and scratch removal.
  if (report.refused) return { ...report, failure: "server-request" };
  const expectedRequests = arm === "inventory" ? 1 : 2;
  if (!result.failure && (arrivals !== report.modelRequests || arrivals !== expectedRequests)) return { ...report, failure: "unexpected-model-request" };
  if (!result.failure && arm !== "inventory" && report.output?.classification !== (arm === "wrong-namespace" ? "control-match" : "default-mode-unavailable"))
    return { ...report, failure: "changed-output" };
  return { ...report, ...result };
}

const interactions = process.argv.length === 3 && process.argv[2] === "--interactions";
if (process.platform !== "win32" || (!interactions && process.argv.length !== 2)) throw Error("Run on Windows with optional --interactions.");
const exe = await realpath(codexExecutable());
const first = await run(exe, "inventory");
const reports = [first];
if (interactions && first.completed) {
  if (first.inventory.sha256 !== "d39cb0df99fcd743d0f361bb5d5b8524842386e635aec72612c898d1bf5d3f46") throw Error("Review changed surface before generating interactions.");
  for (const profile of ["observe", "push"]) {
    const report = await run(exe, "inventory", undefined, profile);
    if (report.completed) {
      const namespace = report.inventory.tools.filter(t => t.type === "namespace");
      const functions = report.inventory.tools.filter(t => t.type === "function").map(t => t.name).sort();
      if (JSON.stringify(namespace) !== JSON.stringify(first.inventory.tools.filter(t => t.type === "namespace")) ||
          JSON.stringify(functions) !== JSON.stringify(profiles[profile].map(t => t.name).sort()) ||
          functions.length + namespace.length !== report.inventory.tools.length) report.failure = "profile-inventory";
    }
    reports.push(report);
    if (report.failure) break;
  }
  for (const arm of ["legacy", "namespaced", "wrong-namespace", "stop"]) {
    if (reports.at(-1).failure) break;
    const report = await run(exe, arm, first.inventory.sha256);
    reports.push(report);
    if (report.failure) break;
  }
}
console.log(JSON.stringify({ version, sha256, provider: "generated loopback", mode: "default", reports }, null, 2));
if (reports.some((r) => r.failure)) process.exitCode = 1;
