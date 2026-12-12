// Windows only. Synthetic loopback responses, no credentials or real provider.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { isolatedClaudeEnvironment } from "../../src/knowledge/claude-read-launch.ts";
import { CODEX_DISABLED_BUILTINS } from "../../src/knowledge/codex-task-launcher.ts";
import { stopTree } from "../../src/knowledge/process-tree.ts";

const { AC_CODEX: codex, AC_CLAUDE: claude, SystemRoot } = process.env;
assert(process.platform === "win32" && isAbsolute(codex) && isAbsolute(claude) && isAbsolute(SystemRoot));
const temp = realpathSync.native(tmpdir());
const root = mkdtempSync(join(temp, "ac-billing-"));
for (const name of ["profile", "temp", "codex", "claude", "workspace"]) mkdirSync(join(root, name));
const cwd = join(root, "workspace");
const env = isolatedClaudeEnvironment(root, SystemRoot);
const key = randomUUID();
const counts = { codex: 0, claude: 0 };
const interrupted = new Set();
const server = createServer((req, res) => {
  req.resume();
  const provider = req.url === "/v1/responses" ? "codex" : req.url?.split("?")[0] === "/v1/messages" ? "claude" : null;
  if (req.method !== "POST" || !provider || (req.headers.authorization !== "Bearer " + key && req.headers["x-api-key"] !== key))
    return res.writeHead(403).end();
  const n = ++counts[provider];
  res.writeHead(200, { "content-type": "text/event-stream" });
  if (n > 1) {
    res.flushHeaders();
    res.once("close", () => interrupted.add(provider));
    return;
  }
  const emit = (type, fields = {}) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
  if (provider === "codex") {
    const id = "resp_fixture";
    emit("response.created", { response: { id } });
    emit("response.output_item.done", {
      output_index: 0,
      item: { type: "message", role: "assistant", id: "msg_fixture", content: [{ type: "output_text", text: "done" }] },
    });
    emit("response.completed", {
      response: {
        id,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          total_tokens: 15,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    });
  } else {
    emit("message_start", {
      message: {
        type: "message",
        id: "msg_example",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10000, output_tokens: 0 },
      },
    });
    emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    emit("content_block_delta", { index: 0, delta: { type: "text_delta", text: "done" } });
    emit("content_block_stop", { index: 0 });
    emit("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
    emit("message_stop");
  }
  res.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port;
async function until(check, stage) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await sleep(25);
  }
  throw Error("Timeout at " + stage + " " + JSON.stringify(counts));
}
let safeToRemove = true;
async function run(exe, args, extra, test) {
  const child = spawn(exe, args, { cwd, env: { ...env, ...extra }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const closed = once(child, "close");
  const events = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      events.push(JSON.parse(line));
    } catch {}
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  const wait = (predicate, stage) => until(() => events.find(predicate), stage);
  try {
    await test(send, wait);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      safeToRemove = false;
      assert(await stopTree(child.pid, closed));
      safeToRemove = true;
    }
    await closed;
  }
}
async function codexCheck() {
  const settings = [
    'model_provider="probe"',
    'model_providers.probe.name="probe"',
    'model_providers.probe.base_url="' + url + '/v1"',
    'model_providers.probe.wire_api="responses"',
    'model_providers.probe.env_key="PROBE_KEY"',
    'model="ac-generated-loopback"',
    ...CODEX_DISABLED_BUILTINS,
  ];
  await run(codex, ["app-server", ...settings.flatMap((s) => ["-c", s])], { CODEX_HOME: join(root, "codex"), PROBE_KEY: key }, async (send, wait) => {
    let seq = 0;
    async function rpc(method, params) {
      const id = ++seq;
      send({ id, method, params });
      const r = await wait((m) => m.id === id && !m.method, method);
      assert(!r.error, method + " failed");
      return r.result;
    }
    await rpc("initialize", { clientInfo: { name: "ac-billing", version: "0.0.1" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized" });
    const t = await rpc("thread/start", { cwd, ephemeral: false, sandbox: "read-only", approvalPolicy: "never", environments: [] });
    assert.equal(t.modelProvider, "probe");
    const threadId = t.thread.id;
    const input = [{ type: "text", text: "Fixture.", text_elements: [] }];
    const clientId = randomUUID();
    const firstReceipt = await rpc("thread/queue/add", { threadId, input, clientUserMessageId: clientId });
    assert.equal(firstReceipt.queuedSubmission.clientUserMessageId, clientId);
    assert.equal(firstReceipt.queuedSubmission.turnId, undefined);
    // A persistent subscriber can correlate auto-start after the queue acknowledgement.
    const started = await wait(
      (m) => m.method === "item/started" && m.params.threadId === threadId && m.params.item.type === "userMessage" && m.params.item.clientId === clientId,
      "attributed user item",
    );
    const firstTurn = started.params.turnId;
    assert.ok(typeof firstTurn === "string" && firstTurn.length > 0);
    console.log("Codex: user item linked the queued client ID to the running turn.");
    const completed = (id) => wait((m) => m.method === "turn/completed" && m.params.threadId === threadId && m.params.turn.id === id, "turn status");
    assert.equal((await completed(firstTurn)).params.turn.status, "completed");
    const u = await wait((m) => m.method === "thread/tokenUsage/updated" && m.params.turnId === firstTurn && m.params.threadId === threadId, "usage");
    assert.equal(u.params.tokenUsage.last.totalTokens, 15);
    const second = await rpc("turn/start", { threadId, input });
    await until(() => counts.codex === 2, "second codex request");
    const clientUserMessageId = randomUUID();
    const { queuedSubmission: q } = await rpc("thread/queue/add", { threadId, input, clientUserMessageId });
    assert.equal(q.clientUserMessageId, clientUserMessageId);
    assert.equal(q.turnId, undefined);
    assert.equal((await rpc("thread/queue/delete", { threadId, queuedSubmissionId: q.id })).deleted, true);
    console.log("Codex: queue acknowledgement has no turn ID. Deleted the pending synthetic submission.");
    await rpc("turn/interrupt", { threadId, turnId: second.turn.id });
    assert.equal((await completed(second.turn.id)).params.turn.status, "interrupted");
    await until(() => interrupted.has("codex"), "codex disconnect");
    console.log("Codex: attributed 15 synthetic tokens, interrupted second turn by ID, observed disconnect.");
  });
}
async function claudeCheck() {
  const args = [
    "--bare",
    "--restricted",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--disable-slash-commands",
    "--no-session-persistence",
    "--tools",
    "",
    "--permission-mode",
    "dontAsk",
    "--model",
    "claude-sonnet-4-6",
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
  ];
  const extra = { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: url };
  const user = { type: "user", message: { role: "user", content: "Fixture." } };
  await run(claude, [...args, "--max-budget-usd", "0.01"], extra, async (send, wait) => {
    send(user);
    const r = await wait((m) => m.type === "result", "budget result");
    console.log("Claude result", r.subtype, r.total_cost_usd);
    assert.equal(r.subtype, "error_max_budget_usd");
    assert(r.total_cost_usd > 0.01);
  });
  await run(claude, args, extra, async (send, wait) => {
    send(user);
    await until(() => counts.claude === 2, "second claude request");
    send({ type: "control_request", request_id: "stop", request: { subtype: "interrupt" } });
    await wait((m) => m.type === "control_response" && m.response?.request_id === "stop" && m.response.subtype === "success", "interrupt acknowledgement");
    await until(() => interrupted.has("claude"), "claude disconnect");
    console.log("Claude Code: control interrupt acknowledged, observed disconnect.");
  });
}
try {
  await codexCheck();
  await claudeCheck();
  assert.deepEqual(counts, { codex: 2, claude: 2 });
} finally {
  server.closeAllConnections();
  server.close();
  assert(safeToRemove && realpathSync.native(root) === root);
  assert.equal(dirname(root), temp);
  assert(basename(root).startsWith("ac-billing-"));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
