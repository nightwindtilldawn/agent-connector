// Native Windows generated-data receiver. Library only. No account, grants, CLI mode, remote URL
// or provider selection. A failed or uncertain run throws and can never supply a successful receipt.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { addAbortListener, once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  CODEX_DISABLED_BUILTINS,
  CODEX_LOOPBACK_MODEL,
  CodexTaskProtocolRefusal,
  CodexTaskThread,
  qualifiedCodexExecutable,
} from "../../src/knowledge/codex-task-launcher.ts";
import { stopTree } from "../../src/knowledge/process-tree.ts";
import { trialDigest } from "../shared-memory-p0/trial.ts";
import { ProbeFailure } from "./thread-attribution.ts";
import {
  checkStudyStartup,
  checkStudyTools,
  studyDeadlineMs,
  studySettingsDigest,
  studySurface,
  studyThreadSettings,
  studyTools,
  studyToolsDigest,
} from "./study-tools.ts";
import { studyWire } from "./study-wire.ts";

const now = () => Math.floor(performance.now());
const refusal = (phase) => new CodexTaskProtocolRefusal("generated-study", phase);
const usage = {
  input_tokens: 10,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 5,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 15,
};

async function endpoint(wire, home, key, observe, failure) {
  let arrivals = 0,
    completed = 0;
  const server = createServer(async (req, res) => {
    const sequence = ++arrivals;
    let phase = "endpoint";
    try {
      if (sequence !== completed + 1 || req.method !== "POST" || req.url !== "/v1/responses" || req.headers.authorization !== "Bearer " + key)
        throw refusal(phase);
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4_000_000) throw refusal("request-size");
      }
      failure.check();
      const request = JSON.parse(body);
      phase = "inventory";
      if (request.model !== CODEX_LOOPBACK_MODEL) throw refusal("model");
      checkStudyTools(request.tools);
      phase = "startup";
      if (sequence === 1) checkStudyStartup(request.input, home, process.env.USERPROFILE);
      phase = "history";
      const item = wire.respond(request.input);
      const content = request.input.at(-1).content;
      if (sequence === 1 && content.length === 2) observe({ type: "received", frame: content[0].text });
      wire.check();
      const id = "resp_" + sequence;
      res.writeHead(200, { "content-type": "text/event-stream" });
      observe({ type: "response", totalTokens: usage.total_tokens });
      for (const event of [
        { type: "response.created", response: { id } },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, usage } },
      ])
        res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      res.end();
      completed++;
    } catch (error) {
      failure.fail(error instanceof CodexTaskProtocolRefusal ? error : refusal(phase));
      res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.on("error", failure.fail);
  return {
    url: "http://127.0.0.1:" + server.address().port + "/v1",
    close: async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      if (arrivals !== completed) failure.fail(refusal("incomplete-response"));
    },
  };
}

function launch(exe, workspace, home, url, key) {
  const config = [
    'model_provider="probe"',
    'model_providers.probe.name="probe"',
    'model_providers.probe.base_url="' + url + '"',
    'model_providers.probe.wire_api="responses"',
    'model_providers.probe.env_key="PROBE_KEY"',
    'model="' + CODEX_LOOPBACK_MODEL + '"',
    ...CODEX_DISABLED_BUILTINS,
  ];
  return spawn(exe, ["app-server", ...config.flatMap((c) => ["-c", c])], {
    cwd: workspace,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      SystemRoot: process.env.SystemRoot,
      PATH: join(process.env.SystemRoot, "System32"),
      CODEX_HOME: home,
      USERPROFILE: home,
      HOME: home,
      PROBE_KEY: key,
      LOCALAPPDATA: join(home, "local"),
      APPDATA: join(home, "roaming"),
      TEMP: join(home, "temp"),
      TMP: join(home, "temp"),
    },
  });
}

async function receive(child, thread, workspace, assignment, wire, observe, failure) {
  const done = Promise.withResolvers();
  const pending = new Map();
  const rpcIds = new Set();
  let id = 0;
  const write = (message) => {
    failure.check();
    if (!child.stdin.writable) throw refusal("stream");
    const serialized = JSON.stringify(message) + "\n";
    wire.check();
    child.stdin.write(serialized);
  };
  // Accept phase transitions synchronously. Multiple RPC lines may arrive in one stdout chunk.
  const request = (method, params, accept) => {
    const reply = Promise.withResolvers();
    pending.set(++id, (result) => reply.resolve(accept(result)));
    write({ id, method, params });
    return failure.wait(reply.promise);
  };
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    try {
      failure.check();
      if (line.length > 4_000_000) throw refusal("line-size");
      const m = JSON.parse(line);
      if ("id" in m && !("method" in m)) {
        const callback = pending.get(m.id);
        if (!callback || !("result" in m) || "error" in m) throw refusal("rpc-reply");
        pending.delete(m.id);
        return callback(m.result);
      }
      const { method, params } = m;
      if ("id" in m) {
        if (method !== "item/tool/call" || rpcIds.has(m.id) || !Number.isSafeInteger(m.id)) throw refusal("rpc-method");
        rpcIds.add(m.id);
        const name = thread.toolCall(params);
        const { text, investigationDigest } = wire.reply(params.callId, name, params.arguments);
        observe({ type: "call", callId: params.callId, investigationDigest, purpose: "new" });
        write({ id: m.id, result: { contentItems: [{ type: "inputText", text }], success: true } });
        return;
      }
      if (thread.completed && ["error", "item/started", "item/completed", "turn/started", "turn/completed", "thread/tokenUsage/updated"].includes(method))
        throw refusal("late-notification");
      const completed = thread.notification(method, params);
      if (method === "thread/tokenUsage/updated" || (method === "item/completed" && params.item.type === "agentMessage") || method === "turn/completed")
        observe({ type: "notification", method, params });
      if (completed) done.resolve();
    } catch (error) {
      failure.fail(error instanceof CodexTaskProtocolRefusal ? error : refusal("protocol"));
    }
  });
  // Keep the line listener through process close. A late invalid message still invalidates the run.
  await request("initialize", { clientInfo: { name: "agent-connector-study", version: "0.0.1" }, capabilities: { experimentalApi: true } }, (result) =>
    thread.initialized(result),
  );
  write({ method: "initialized" });
  const threadId = await request("thread/start", { cwd: workspace, ...studyThreadSettings(), dynamicTools: studyTools() }, (result) =>
    thread.threadStarted(result),
  );
  const route = { unit: assignment.unit, enrollment: assignment.enrollment, sessionDigest: trialDigest(threadId), workspaceDigest: trialDigest(workspace) };
  await request("turn/start", { threadId, input: wire.input }, (result) => {
    const turnId = thread.turnStarted(result);
    observe({ type: "launch", threadId, turnId, route });
  });
  await failure.wait(done.promise);
  failure.check();
  return wire.finish(thread.answer);
}

async function registered({ version, sha256 }) {
  const { exe, build } = await qualifiedCodexExecutable();
  if (build.toolSurface !== studySurface || !build.profiles.includes("read") || build.version !== version || build.sha256 !== sha256) throw refusal("identity");
  return exe;
}

// An error never settles the slot. Preserve partial observations for a separate stop log,
// without retaining native replies, model text, host paths or identifiers on the error.
const partial = new WeakMap();
export function studyFailureSnapshot(error) {
  return partial.get(error);
}

export async function runStudyReceiver({ signal, startedAt = performance.now(), ...request }) {
  if (!Number.isFinite(startedAt) || startedAt < 0 || startedAt > performance.now()) throw refusal("dispatch");
  const observations = [{ type: "dispatch", atMs: Math.floor(startedAt) }];
  try {
    if (!(signal instanceof AbortSignal) || signal.aborted) throw refusal("dispatch");
    return await drive(structuredClone(request), signal, observations);
  } catch (error) {
    const responses = observations.filter((e) => e.type === "response");
    const tokens = observations.findLast((e) => e.method === "thread/tokenUsage/updated")?.params?.tokenUsage?.total?.totalTokens;
    const reported = error instanceof CodexTaskProtocolRefusal ? error : refusal("runtime");
    partial.set(
      reported,
      Object.freeze({
        dispatchAtMs: observations[0].atMs,
        observedAtMs: now(),
        launched: observations.some((e) => e.type === "launch"),
        received: observations.some((e) => e.type === "received"),
        calls: observations.filter((e) => e.type === "call").length,
        responses: responses.length,
        scriptedTokens: responses.reduce((total, r) => total + r.totalTokens, 0),
        nativeTokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null,
        turnCompleted: observations.some((e) => e.method === "turn/completed"),
      }),
    );
    throw reported;
  }
}

async function drive(assignment, signal, observations) {
  const { version, sha256, lookupDigest, toolLimit } = assignment;
  const observe = (o) => observations.push({ ...o, atMs: now() });
  const failure = new ProbeFailure();
  const deadlineAtMs = observations[0].atMs + studyDeadlineMs;
  let child;
  const wire = studyWire(assignment, {
    lookupDigest,
    toolLimit,
    deadlineAtMs,
    signal,
    current: () => {
      failure.check();
      return child?.exitCode === null && child.signalCode === null && child.stdin.writable;
    },
  });
  const abort = () => failure.fail(refusal("cancelled"));
  const dir = await mkdtemp(join(await realpath(tmpdir()), "ac-generated-study-"));
  const home = join(dir, "home"),
    workspace = join(dir, "workspace");
  const key = randomUUID();
  let removable = true,
    model,
    result,
    listener;
  try {
    for (const path of [workspace, home, join(home, "local"), join(home, "roaming"), join(home, "temp")]) await mkdir(path);
    model = await endpoint(wire, home, key, observe, failure);
    const exe = await registered(assignment);
    const thread = new CodexTaskThread({ home, workspace, version, provider: "probe", model: CODEX_LOOPBACK_MODEL, tools: studyTools().map((t) => t.name) });
    failure.check();
    if (signal.aborted) throw refusal("cancelled");
    if (performance.now() >= deadlineAtMs) throw refusal("deadline");
    child = launch(exe, workspace, home, model.url, key);
    removable = false;
    const closed = new Promise((resolve) => child.once("close", resolve));
    const deadline = setTimeout(() => failure.fail(refusal("deadline")), Math.max(0, deadlineAtMs - performance.now()));
    child.once("error", failure.fail);
    child.once("close", failure.fail);
    child.stdin.on("error", failure.fail);
    try {
      listener = addAbortListener(signal, abort);
      result = await receive(child, thread, workspace, assignment, wire, observe, failure);
    } finally {
      wire.close();
      clearTimeout(deadline);
      child.off("close", failure.fail);
      if (!child.pid || child.exitCode !== null || child.signalCode !== null || !(await stopTree(child.pid, closed))) throw refusal("teardown");
      removable = true;
    }
  } finally {
    listener?.[Symbol.dispose]();
    try {
      await model?.close();
    } finally {
      if (removable) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
  failure.check();
  await registered(assignment);
  if (signal.aborted) throw refusal("cancelled");
  if (performance.now() >= deadlineAtMs) throw refusal("deadline");
  return { ...result, observations, version, sha256, lookupDigest: wire.lookupDigest, toolsDigest: studyToolsDigest, settingsDigest: studySettingsDigest };
}
