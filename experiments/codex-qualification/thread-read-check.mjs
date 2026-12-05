// Two native ephemeral threads in one private stdio app-server. Only generated data.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const invoke = promisify(execFile);
const sha = "6c6b97a54db72d435dad217f7a428add2b40318f4cb077409ad1945bd7923541";
const build = "codex-cli 0.173.0-alpha.4.1";
const toolName = "fixture_read";
const schema = { type: "object", properties: {}, additionalProperties: false };
const token = () => randomUUID();
const id = prefix => prefix + randomUUID().replaceAll("-", "");
const bounded = (p, ms, failure) => Promise.race([p, delay(ms, null, { ref: false }).then(() => { throw Error(failure); })]);

function events(res, item, model) {
  const response = { id: id("resp_"), object: "response", model, status: "completed", output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  res.writeHead(200, { "content-type": "text/event-stream" });
  let sequence = 0;
  const send = (type, fields) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, sequence_number: sequence++, ...fields }) + "\n\n");
  send("response.created", { response: { ...response, status: "in_progress", output: [] } });
  send("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress" } });
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", { response });
  res.end();
}

async function run() {
  if (process.platform !== "win32" || process.argv.length !== 2) throw Error("Run this generated fixture on Windows without arguments.");
  const { stdout } = await invoke("where.exe", ["codex.exe"], { windowsHide: true });
  const exe = await realpath(stdout.trim().split(/\r?\n/)[0]);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(exe)) hash.update(chunk);
  assert.equal(hash.digest("hex"), sha, "Installed Codex differs from the measured candidate.");
  const temp = await realpath(tmpdir()), root = await mkdtemp(join(temp, "ac-codex-thread-"));
  const home = join(root, "profile"), workspace = join(root, "project"), codexHome = join(root, "codex");
  const recipient = token(), canary = "generated-quote-" + token();
  const roles = ["selected", "ownerOnly"].map(name => ({ name, prompt: "Generated task " + token(), call: id("call_"), phases: 0 }));
  let modelFailure, streamFailure, stopped = true, cleanExit = false, child, exit, steps = 0, stage = "setup";
  const model = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/responses"); assert.equal(req.headers.authorization, "Bearer " + recipient);
      let size = 0; const parts = [];
      for await (const part of req) { size += part.length; assert.ok(size < 1048576); parts.push(part); }
      const request = JSON.parse(Buffer.concat(parts).toString());
      const input = JSON.stringify(request.input);
      const matches = roles.filter(r => input.includes(r.prompt));
      assert.equal(matches.length, 1);
      const role = matches[0];
      const phase = role.phases++;
      if (phase === 0) {
        assert.ok(!input.includes(canary));
        assert.ok(JSON.stringify(request.tools).includes('"' + toolName + '"'));
        events(res, { type: "function_call", id: id("fc_"), call_id: role.call, name: toolName, arguments: "{}", status: "completed" }, request.model);
      } else {
        assert.equal(phase, 1);
        const outputs = request.input.filter(i => i.type === "function_call_output");
        assert.equal(outputs.length, 1); assert.equal(outputs[0].call_id, role.call);
        const value = JSON.stringify(outputs[0].output);
        assert.equal(input.includes(canary), role === roles[0]);
        assert.ok(value.includes(role === roles[0] ? canary : "unavailable"));
        events(res, { type: "message", id: id("msg_"), role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "Complete.", annotations: [] }] }, request.model);
      }
    } catch (e) {
      modelFailure = e;
      res.writeHead(400).end();
    }
  });
  try {
    await Promise.all([home, workspace, codexHome].map(path => mkdir(path)));
    model.listen(0, "127.0.0.1"); await once(model, "listening");
    const base = "http://127.0.0.1:" + model.address().port;
    await writeFile(join(codexHome, "config.toml"), [
      'model = "gpt-5.4"', 'model_provider = "fixture"', 'approval_policy = "never"', 'sandbox_mode = "read-only"',
      'chatgpt_base_url = "' + base + '"', 'web_search = "disabled"', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
      '[model_providers.fixture]', 'name = "Generated fixture"', 'base_url = "' + base + '/v1"', 'env_key = "FIXTURE_TOKEN"',
      'wire_api = "responses"', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    ].join("\n") + "\n");
    const sys = process.env.SystemRoot;
    const env = { SystemRoot: sys, WINDIR: sys, PATH: join(sys, "System32"), HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      CODEX_HOME: codexHome, TEMP: root, TMP: root, FIXTURE_TOKEN: recipient, OPENAI_BASE_URL: base + "/v1",
      HTTP_PROXY: base, HTTPS_PROXY: base, ALL_PROXY: base, NO_PROXY: "127.0.0.1,localhost" };
    assert.equal((await invoke(exe, ["--version"], { env, cwd: workspace, windowsHide: true, timeout: 5000 })).stdout.trim(), build);
    child = spawn(exe, ["app-server", "--listen", "stdio://"], { env, cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    stopped = false;
    exit = once(child, "close");
    child.stderr.resume(); child.stdin.on("error", () => {});
    const queue = [], lines = createInterface({ input: child.stdout });
    let wake;
    lines.on("line", line => {
      try {
        assert.ok(line.length < 1048576 && queue.length < 300);
        queue.push(JSON.parse(line));
      } catch { streamFailure = true; }
      wake?.();
    });
    const send = msg => child.stdin.write(JSON.stringify(msg) + "\n");
    const next = async predicate => {
      const until = Date.now() + 15000;
      while (Date.now() < until) {
        if (streamFailure) throw Error("App-server stream exceeded fixture bounds or contained malformed JSON.");
        if (modelFailure) throw Error("Loopback model observations differed from the expected request at " + stage + ".");
        if (queue.some(m => m.method && m.id !== undefined && m.method !== "item/tool/call")) throw Error("Unexpected app-server request.");
        const index = queue.findIndex(predicate);
        if (index >= 0) return queue.splice(index, 1)[0];
        await Promise.race([new Promise(r => { wake = r; }), delay(Math.min(200, until - Date.now()))]);
        if (child.exitCode !== null || child.signalCode !== null) throw Error("App-server exited at " + stage);
      }
      throw Error("Timed out at " + stage + " (model phases " + roles.map(r => r.phases).join("/") + "; events " + [...new Set(queue.map(q => q.method))].filter(Boolean).join(",") + ").");
    };
    const rpc = async (method, params) => {
      const rpcId = ++steps; send({ id: rpcId, method, params });
      const reply = await next(m => m.id === rpcId && !m.method);
      if (reply.error) throw Error(method + " refused (" + reply.error.code + ").");
      return reply.result;
    };
    stage = "initialize";
    await rpc("initialize", { clientInfo: { name: "generated_fixture", version: "1" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized", params: {} });
    for (const role of roles) {
      stage = "thread/start";
      const started = await rpc(stage, { cwd: workspace, modelProvider: "fixture", model: "gpt-5.4", sandbox: "read-only", approvalPolicy: "never",
        ephemeral: true, dynamicTools: [{ name: toolName, description: "Return the generated record when authorized.", inputSchema: schema }] });
      assert.equal(await realpath(started.cwd), workspace);
      assert.equal(started.modelProvider, "fixture");
      assert.equal(started.thread.ephemeral, true);
      assert.equal(started.approvalPolicy, "never");
      assert.equal(started.sandbox.type, "readOnly");
      role.thread = started.thread.id;
      assert.ok(typeof role.thread === "string" && role.thread.length > 0);
    }
    assert.notEqual(roles[0].thread, roles[1].thread);
    for (const role of roles) {
      stage = "turn/start";
      const started = await rpc(stage, { threadId: role.thread, input: [{ type: "text", text: role.prompt, text_elements: [] }] });
      role.turn = started.turn.id;
      assert.ok(typeof role.turn === "string" && role.turn.length > 0);
    }
    stage = "dynamic calls";
    const pending = [];
    // Hold both requests before answering either. The model provides only empty arguments.
    for (let i = 0; i < roles.length; i++) {
      const call = await next(m => m.method === "item/tool/call");
      const { threadId, turnId, callId, tool, arguments: args } = call.params;
      const role = roles.find(r => r.thread === threadId && r.turn === turnId);
      assert.ok(role); assert.equal(role.call, callId); assert.equal(tool, toolName); assert.deepEqual(args, {});
      assert.ok(!pending.some(p => p.role === role || p.id === call.id));
      pending.push({ id: call.id, role });
    }
    assert.equal(pending.length, 2);
    for (const p of pending) send({ id: p.id, result: { success: p.role === roles[0],
      contentItems: [{ type: "inputText", text: p.role === roles[0] ? canary : "unavailable" }] } });
    stage = "turn completion";
    for (const role of roles) {
      const notification = await next(m => m.method === "turn/completed" && m.params.threadId === role.thread);
      assert.equal(notification.params.turn.id, role.turn); assert.equal(notification.params.turn.status, "completed"); assert.equal(role.phases, 2);
    }
    assert.ok(!modelFailure && !streamFailure && !queue.some(m => m.method === "item/tool/call"));
  } finally {
    if (child) {
      child.stdin.end();
      try {
        const [code, signal] = await bounded(exit, 4000, "App-server close timed out.");
        cleanExit = code === 0 && signal === null;
      }
      catch { child.kill(); await bounded(exit, 3000, "App-server process retained."); }
      stopped = true;
    }
    if (model.listening) await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); });
    if (stopped && await realpath(root) === root && dirname(root) === temp && basename(root).startsWith("ac-codex-thread-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
    }
  }
  assert.ok(cleanExit, "App-server did not exit cleanly after stdio closed.");
  console.log(JSON.stringify({ build, privateAppServers: 1, threads: 2, simultaneousPendingCalls: 2, matchedNativeThreadTurnAndScriptedCall: 2,
    selectedResults: 1, withheldResults: 1, generatedQuoteInSelectedModelHistoryOnly: true, cleanExit }));
}

await run();
