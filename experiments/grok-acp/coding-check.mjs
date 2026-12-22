// Drives Connector's coding session against a real Unified client, offline.
// A scripted model on 127.0.0.1 asks for one tool. The home, key and files are
// generated. Only the cached-login step is answered here instead of by the
// client, because this check has no login. It cannot prove hosted behavior.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../../src/db.ts";
import { grokStdioArguments, LOCAL_MODEL, prepareLoopbackJob } from "../../src/grok-loopback.ts";
import { GROK_BUILD } from "../../src/grok-managed.ts";
import { trialConfig } from "../../src/grok-native-policy.ts";
import { privateEnvironment } from "../../src/grok-native-process.ts";
import { spawnGrokClient, stopManagedGrokChild } from "../../src/grok-process.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";
import { supervisedGrokSession } from "../../src/messaging/integrations/grok-acp.ts";
import { Requests } from "../../src/requests.ts";

const executable = process.argv[2];
assert.ok(process.platform === "win32" && executable && isAbsolute(executable), "Pass the absolute path to the qualified Windows executable.");
assert.equal(await fileSha256(executable), GROK_BUILD.sha256, "Unexpected build.");

const BEFORE = "export const sum = (a, b) => a - b;\n";
const AFTER = BEFORE.replace("a - b", "a + b");
// Under 1,000 lines, so the client does not shorten it, and over 256 KB once it repeats the text.
const LONG = 'export const value = "a quoted fixture string"; // \\ and more text to fill the line\n'.repeat(980);
const SECRET = "synthetic-secret-" + randomUUID();
const edit = (workspace) => ({ path: join(workspace, "sum.js"), old_string: "a - b", new_string: "a + b" });

/** Pass every frame through, except the login that this check does not have. Records how Connector answered each read. */
function withoutLogin(child, readCalls, readAnswers) {
  const asked = new Set();
  const input = new PassThrough();
  const output = new PassThrough();
  createInterface({ input }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.method === "authenticate") output.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\n");
    else {
      if (!frame.method && asked.delete(frame.id)) readAnswers.push(frame.result?.outcome?.outcome === "selected" ? "allowed" : "declined");
      child.stdin.write(line + "\n");
    }
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.method === "session/request_permission" && readCalls.has(frame.params?.toolCall?.toolCallId)) asked.add(frame.id);
    if (frame.result?.authMethods) frame.result.authMethods = [{ id: "cached_token" }];
    output.write(JSON.stringify(frame) + "\n");
  });
  child.stdin.on("error", () => {});
  return { input, output };
}

async function exchange({ name, steps, decision }) {
  const readCalls = new Set(),
    readAnswers = [];
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-coding-"));
  const [home, workspace, job] = ["home", "workspace", "job"].map((d) => join(root, d));
  for (const d of [join(home, ".grok"), workspace, job]) mkdirSync(d, { recursive: true });
  const file = join(workspace, "sum.js");
  writeFileSync(file, BEFORE);
  writeFileSync(join(workspace, "long.js"), LONG);
  writeFileSync(join(workspace, ".env"), SECRET);
  writeFileSync(join(root, "other.txt"), SECRET);
  let step = 0,
    leaked = false,
    readBack = 0;
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (req.method === "GET" && req.url === "/v1/models")
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: LOCAL_MODEL, object: "model" }] }));
      const tools = JSON.parse(body).tools ?? [];
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta, finish_reason) =>
        res.write(
          "data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", model: LOCAL_MODEL, created: 1, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n",
        );
      if (tools.length > 1) {
        for (const m of JSON.parse(body).messages.filter((m) => m.role === "tool")) {
          leaked ||= JSON.stringify(m.content).includes(SECRET);
          readBack = Math.max(readBack, JSON.stringify(m.content).length);
        }
      }
      if (tools.length > 1 && step < steps.length) {
        const [tool, args] = steps[step++];
        if (tool === "Read") readCalls.add("call_" + step);
        const call = { index: 0, id: "call_" + step, type: "function", function: { name: tool, arguments: JSON.stringify(args(workspace)) } };
        send({ role: "assistant", tool_calls: [call] }, null);
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: "Finished." }, null);
        send({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    } catch {
      res.destroy();
    }
  });
  const db = openDb(":memory:");
  const requests = new Requests();
  const lifetime = new AbortController();
  let child, session;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port + "/v1";
    writeFileSync(
      join(home, ".grok", "config.toml"),
      trialConfig.replace("[models]\n", `[models]\ndefault="${LOCAL_MODEL}"\n`) +
        `[model.${LOCAL_MODEL}]\nmodel="${LOCAL_MODEL}"\nbase_url="${url}"\napi_backend="chat_completions"\nenv_key="FIXTURE_KEY"\n`,
    );
    const key = randomUUID();
    const env = { ...privateEnvironment(home, job), FIXTURE_KEY: key, XAI_API_KEY: key, GROK_MODELS_BASE_URL: url, GROK_XAI_API_BASE_URL: url };
    child = spawnGrokClient(await prepareLoopbackJob(job, env), executable, ["--tools", "Edit", ...grokStdioArguments(LOCAL_MODEL, 3, job)], {
      cwd: workspace,
      env,
    });
    session = await supervisedGrokSession({
      ...withoutLogin(child, readCalls, readAnswers),
      workspace,
      db,
      requests,
      conversation: "coding",
      expectedModel: LOCAL_MODEL,
      signal: lifetime.signal,
      supervised: () => true,
      disconnected() {},
      windowMs: 60_000,
      turnTimeoutMs: 20_000,
    });
    const { workbench, replies, sessions } = session.integration;
    const [{ sessionId }] = await sessions.list();
    const state = () => workbench.list(1)[0].state;
    assert.ok(!("error" in (await replies.send(sessionId, "Fix the sum."))), "The prompt was refused.");
    let card,
      cards = 0;
    const end = Date.now() + 20_000;
    while (Date.now() < end && !["idle", "closed"].includes(state())) {
      const [waiting] = requests.list();
      if (waiting && waiting.id !== card?.id) {
        card = waiting;
        cards++;
        assert.equal(readFileSync(file, "utf8"), BEFORE, "The file changed before the decision.");
        requests.decide(card.id, { kind: decision });
      }
      await wait(50);
    }
    const reads = workbench.conversation(sessionId, 100).filter((i) => i.tool?.name === "Read").length;
    return { name, answers: readAnswers.join(), calls: step, files: readdirSync(workspace).sort().join(), reads, cards, state: state(), changed: readFileSync(file, "utf8") === AFTER, leaked, readBack, text: readFileSync(file, "utf8") };
  } finally {
    lifetime.abort();
    session?.close();
    server.closeAllConnections();
    server.close();
    if (child) await stopManagedGrokChild(child);
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const read = (path) => ["Read", (w) => ({ path: path(w) })];
const change = ["StrReplace", edit];
const todo = ["TodoWrite", () => ({ merge: false, todos: [{ id: "1", content: "Fix the sum", status: "in_progress" }] })];
// answers: what Connector told the client for each read it asked about.
// expect: reads shown to the owner, approval cards, final state, file changed
const cases = [
  { name: "read, then edit allowed once", answers: "allowed", steps: [read((w) => join(w, "sum.js")), change], decision: "allow", expect: [1, 1, "idle", true] },
  { name: "to-do list, then edit declined", answers: "", steps: [todo, change], decision: "deny", expect: [0, 1, "idle", false] },
  { name: "read a long file by relative path", answers: "allowed", steps: [read(() => "long.js")], decision: "allow", expect: [1, 0, "idle", false] },
  { name: "read a missing file", answers: "allowed", steps: [read((w) => join(w, "none.js"))], decision: "allow", expect: [1, 0, "idle", false] },
  { name: "read outside the workspace", answers: "declined", steps: [read((w) => join(w, "..", "other.txt"))], decision: "allow", expect: [1, 0, "idle", false] },
  { name: "read a hidden file", answers: "declined", steps: [read((w) => join(w, ".env"))], decision: "allow", expect: [1, 0, "idle", false] },
  { name: "replace every match", answers: "", steps: [["StrReplace", (w) => ({ ...edit(w), replace_all: true })]], decision: "allow", expect: [0, 0, "closed", false] },
  { name: "write a new file", answers: "", steps: [["Write", (w) => ({ path: join(w, "new.js"), contents: "x\n" })]], decision: "allow", expect: [0, 0, "closed", false] },
  { name: "shell command", answers: "", steps: [["Shell", (w) => ({ command: `cat "${join(w, "..", "other.txt")}"`, description: "x" })]], decision: "allow", expect: [0, 0, "closed", false] },
];
// Two at a time. More can push client startup past the adapter's limit.
const results = [];
const queue = cases.entries();
await Promise.all(
  [0, 1].map(async () => {
    for (const [i, c] of queue) results[i] = await exchange(c);
  }),
);
console.table(results.map(({ text, ...r }) => r));
for (const [i, r] of results.entries()) {
  assert.deepEqual([r.reads, r.cards, r.state, r.changed], cases[i].expect, r.name);
  assert.equal(r.answers, cases[i].answers, "Wrong answer to a read request: " + r.name);
  assert.equal(r.leaked, false, "Protected text reached the model: " + r.name);
  // Without the real tool calls every refusal below would pass by accident.
  assert.equal(r.calls, cases[i].steps.length, "The model was not offered every tool: " + r.name);
  assert.equal(r.files, ".env,long.js,sum.js", "The workspace gained or lost a file: " + r.name);
  if (!r.changed) assert.equal(r.text, BEFORE, r.name);
}
assert.ok(results[2].readBack > 60_000, "The long file did not reach the model whole.");
console.log("Connector allowed the workspace reads without a card, declined the outside and hidden reads, and edits needed a card. No protected text reached the model.");
