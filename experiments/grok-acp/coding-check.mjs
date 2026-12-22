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
const edit = (workspace) => ({ path: join(workspace, "sum.js"), old_string: "a - b", new_string: "a + b" });

/** Pass every frame through, except the login that this check does not have. */
function withoutLogin(child) {
  const input = new PassThrough();
  const output = new PassThrough();
  createInterface({ input }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.method === "authenticate") output.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\n");
    else child.stdin.write(line + "\n");
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.result?.authMethods) frame.result.authMethods = [{ id: "cached_token" }];
    output.write(JSON.stringify(frame) + "\n");
  });
  child.stdin.on("error", () => {});
  return { input, output };
}

async function exchange({ name, tool, args, decision }) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-coding-"));
  const [home, workspace, job] = ["home", "workspace", "job"].map((d) => join(root, d));
  for (const d of [join(home, ".grok"), workspace, job]) mkdirSync(d, { recursive: true });
  const file = join(workspace, "sum.js");
  writeFileSync(file, BEFORE);
  let offered = 0,
    asked = false;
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
      if (tools.length > 1 && !asked) {
        asked = true;
        offered = tools.length;
        const call = { index: 0, id: "call_1", type: "function", function: { name: tool, arguments: JSON.stringify(args(workspace)) } };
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
      `[models]\nmax_retries=0\ndefault="${LOCAL_MODEL}"\n[model.${LOCAL_MODEL}]\nmodel="${LOCAL_MODEL}"\nbase_url="${url}"\napi_backend="chat_completions"\nenv_key="FIXTURE_KEY"\n`,
    );
    const key = randomUUID();
    const env = { ...privateEnvironment(home, job), FIXTURE_KEY: key, XAI_API_KEY: key, GROK_MODELS_BASE_URL: url, GROK_XAI_API_BASE_URL: url };
    child = spawnGrokClient(await prepareLoopbackJob(job, env), executable, ["--tools", "Edit", ...grokStdioArguments(LOCAL_MODEL, 3, job)], {
      cwd: workspace,
      env,
    });
    session = await supervisedGrokSession({
      ...withoutLogin(child),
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
    let card;
    const end = Date.now() + 20_000;
    while (Date.now() < end && !["idle", "closed"].includes(state())) {
      const [waiting] = requests.list();
      if (waiting && !card) {
        card = waiting;
        assert.equal(readFileSync(file, "utf8"), BEFORE, "The file changed before the decision.");
        requests.decide(card.id, { kind: decision });
      }
      await wait(50);
    }
    return { name, offered, requested: asked, files: readdirSync(workspace).join(), card: card?.toolName ?? "none", state: state(), changed: readFileSync(file, "utf8") === AFTER, text: readFileSync(file, "utf8") };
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

const cases = [
  { name: "edit allowed once", tool: "StrReplace", args: edit, decision: "allow", expect: ["Edit", "idle", true] },
  { name: "edit declined", tool: "StrReplace", args: edit, decision: "deny", expect: ["Edit", "idle", false] },
  { name: "replace every match", tool: "StrReplace", args: (w) => ({ ...edit(w), replace_all: true }), decision: "allow", expect: ["none", "closed", false] },
  { name: "write a new file", tool: "Write", args: (w) => ({ path: join(w, "new.js"), contents: "x\n" }), decision: "allow", expect: ["none", "closed", false] },
  { name: "read a file", tool: "Read", args: (w) => ({ path: join(w, "sum.js") }), decision: "allow", expect: ["none", "closed", false] },
];
// One at a time. A busy computer can push client startup past the adapter's limit.
const results = [];
for (const c of cases) results.push(await exchange(c));
console.table(results.map(({ text, ...r }) => r));
for (const [i, r] of results.entries()) {
  assert.deepEqual([r.card, r.state, r.changed], cases[i].expect, r.name);
  // Without a real tool call every refusal below would pass by accident.
  assert.ok(r.requested && r.offered > 1, "The model was never offered the tool: " + r.name);
  assert.equal(r.files, "sum.js", "The workspace gained or lost a file: " + r.name);
  if (!r.changed) assert.equal(r.text, BEFORE, r.name);
}
console.log("The coding session matches this client's edit messages. Every other tool ends the session.");
