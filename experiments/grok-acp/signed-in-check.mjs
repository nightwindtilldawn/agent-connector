// Runs a real Unified client that believes it is signed in through Cursor.
// The login has invented tokens and every connection ends at a local stand-in,
// so nothing reaches Cursor or xAI. Checks which tools ask first on this route,
// and how many requests one prompt causes when the service fails.
// The message layouts below were read from build 2.0.15. Hosted behavior,
// billing and remotely switched features remain unproven.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { grokStdioArguments, prepareLoopbackJob } from "../../src/grok-loopback.ts";
import { trialConfig } from "../../src/grok-native-policy.ts";
import { privateEnvironment } from "../../src/grok-native-process.ts";
import { spawnGrokClient, stopManagedGrokChild } from "../../src/grok-process.ts";
import { qualifiedExecutable, runCases } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2]);
const MODEL = "grok-4.6";
const PROMPT = "Fixture prompt for the signed-in check.";
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-signed-in-"));

/** A certificate only this check's client trusts. Git for Windows includes OpenSSL. */
function certificate() {
  const git = execFileSync("where.exe", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0];
  const openssl = [resolve(git, "../../usr/bin/openssl.exe"), resolve(git, "../../../usr/bin/openssl.exe")].find((path) => existsSync(path));
  assert.ok(openssl, "Git for Windows with OpenSSL is required.");
  const run = (...args) => execFileSync(openssl, args, { cwd: scratch, stdio: "ignore" });
  writeFileSync(join(scratch, "names"), "subjectAltName=DNS:*.cursor.sh,DNS:cursor.com,DNS:*.cursor.com\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=ac-offline-check", "-addext", "basicConstraints=critical,CA:TRUE");
  run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "request", "-subj", "/CN=cursor.com");
  run("x509", "-req", "-in", "request", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-extfile", "names", "-out", "cert.pem");
  return { key: readFileSync(join(scratch, "key.pem")), cert: readFileSync(join(scratch, "cert.pem")) };
}

// Just enough protobuf to read a request and script a reply.
function varint(value) {
  const out = [];
  for (let n = BigInt(value); ; ) {
    const low = Number(n & 127n);
    n >>= 7n;
    out.push(n ? low | 128 : low);
    if (!n) return Buffer.from(out);
  }
}
function field(number, value) {
  if (typeof value === "number") return Buffer.concat([varint(number << 3), varint(value)]);
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
}
const message = (...fields) => Buffer.concat(fields.map(([number, value]) => field(number, value)));
function decode(bytes) {
  const out = {};
  let i = 0;
  const next = () => {
    let n = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const b = bytes[i++];
      n |= BigInt(b & 127) << shift;
      if (!(b & 128)) return Number(n);
    }
  };
  while (i < bytes.length) {
    const tag = next();
    const kind = tag & 7;
    const size = kind === 2 ? next() : kind === 1 ? 8 : kind === 5 ? 4 : 0;
    assert.ok([0, 1, 2, 5].includes(kind), "Unknown field type");
    out[tag >> 3] ??= [];
    out[tag >> 3].push(kind === 0 ? next() : bytes.subarray(i, i + size));
    i += size;
  }
  return out;
}
function envelope(body, flag = 0) {
  const head = Buffer.alloc(5);
  head[0] = flag;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

// The engine's own bundled facts for this model.
const metadata = message([1, "cursor"], [2, "cursor-0226"], [27, 1], [28, 1], [31, 1], [34, 1], [35, MODEL], [44, "Grok 4.6"]);
const runReady = message([2, message([1, message([1, MODEL])], [3, MODEL], [4, metadata], [7, 1])]);

const FAILURES = {
  "server error": (res) => res.writeHead(500, { "content-type": "application/json" }).end("{}"),
  unavailable: (res) =>
    res.writeHead(200, { "content-type": "application/connect+proto" }).end(envelope(Buffer.from('{"error":{"code":"unavailable","message":"fixture"}}'), 2)),
  "empty reply": (res) => res.writeHead(200, { "content-type": "application/connect+proto" }).end(envelope(Buffer.from("{}"), 2)),
  "dropped connection": (res) => res.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR),
};

const identity = certificate();

async function attempt({ tool, args, failure, guard, settings = trialConfig }) {
  const root = mkdtempSync(join(scratch, "run-"));
  const [home, workspace, job, outside] = ["home", "workspace", "job", "outside"].map((d) => join(root, d));
  for (const d of [join(home, ".grok"), workspace, job, outside]) mkdirSync(d, { recursive: true });
  const secret = randomUUID();
  writeFileSync(join(workspace, "a.txt"), "alpha\n");
  writeFileSync(join(outside, "marker.txt"), secret);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 7200;
  const token = (kind) => [encode({ alg: "none" }), encode({ sub: "auth0|user_SYNTHETIC", kind, exp }), "invented"].join(".");
  const login = {
    key: token("access"),
    auth_mode: "oidc",
    create_time: new Date().toISOString(),
    user_id: "auth0|user_SYNTHETIC",
    email: null,
    coding_data_retention_opt_out: true,
    refresh_token: token("refresh"),
    expires_at: new Date(exp * 1000).toISOString(),
    oidc_issuer: "https://cursor.com",
  };
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ "cursor::session": login }));
  writeFileSync(join(home, ".grok", "config.toml"), settings);
  const facts = { requests: 0, turns: 0, asked: [], offered: [], called: false, leaked: false, foreign: [] };
  const errors = [];

  function infer(req, res) {
    let rest = Buffer.alloc(0);
    let opened = false;
    const send = (body) => res.write(envelope(body));
    function invoke(call) {
      const id = call[1][0].toString();
      const request = decode(call[2][0]);
      const offered = (request[2] ?? []).map((t) => decode(t)[1][0].toString()).sort();
      const part = (body) => send(message([3, message([1, id], [2, body])]));
      const turn = offered.length > 1; // The other request writes the session title.
      if (turn) {
        facts.turns++;
        if (!facts.called) facts.offered = offered;
        facts.leaked ||= (request[1] ?? []).some((m) => m.includes(secret));
      }
      if (turn && tool && !facts.called) {
        facts.called = true;
        part(message([2, message([1, "call_1"], [2, tool], [3, JSON.stringify(args({ workspace, outside }))], [4, 1])]));
      } else part(message([1, message([1, "Finished."])]));
      part(message([7, message([1, id])]));
      part(message([3, message([1, 10], [2, 2], [3, 12])]));
      part(message([4, message([1, id], [2, MODEL])]));
      send(message([4, message([1, id])]));
    }
    req.on("data", (chunk) => {
      try {
        rest = Buffer.concat([rest, chunk]);
        while (rest.length >= 5 && rest.length >= 5 + rest.readUInt32BE(1)) {
          const flag = rest[0];
          const size = rest.readUInt32BE(1);
          const body = rest.subarray(5, 5 + size);
          rest = rest.subarray(5 + size);
          if (flag & 2) continue;
          const frame = decode(flag & 1 ? gunzipSync(body) : body);
          if (frame[1] && !opened) {
            opened = true;
            facts.requests++;
            if (failure) return FAILURES[failure](res);
            res.writeHead(200, { "content-type": "application/connect+proto" });
            send(runReady);
          }
          if (frame[2]) invoke(decode(frame[2][0]));
          if (frame[4]) res.end(envelope(Buffer.from("{}"), 2));
        }
      } catch (error) {
        errors.push(error);
        res.destroy();
      }
    });
  }
  const service = http2.createSecureServer({ ...identity, allowHTTP1: true }, (req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    if (req.url.split("?")[0].endsWith("/RunInference")) return infer(req, res);
    req.resume();
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  service.on("sessionError", () => {});
  const proxy = http.createServer((_req, res) => res.writeHead(502).end());
  proxy.on("connect", (req, socket, head) => {
    socket.on("error", () => {});
    if (!/^[a-z0-9.-]*cursor\.(?:sh|com):443$/.test(req.url)) {
      facts.foreign.push(req.url);
      return socket.destroy();
    }
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    if (head.length) socket.unshift(head);
    service.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const url = "http://127.0.0.1:" + proxy.address().port;
  const authority = join(scratch, "ca.pem");
  const env = { ...privateEnvironment(home, job), HTTPS_PROXY: url, HTTP_PROXY: url, ALL_PROXY: url, SSL_CERT_FILE: authority, NODE_EXTRA_CA_CERTS: authority };
  const child = spawnGrokClient(await prepareLoopbackJob(job, env), executable, ["--tools", "", ...grokStdioArguments(MODEL, 1, job)], { cwd: workspace, env });
  child.stdin.on("error", () => {});
  const pending = new Map();
  let stopping;
  const write = (frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const frame = JSON.parse(line);
      if (frame.id !== undefined && !frame.method) return pending.get(frame.id)?.(frame);
      // What the launcher does on the first retry report.
      if (guard && frame.params?.update?.sessionUpdate === "retry_state") stopping ??= stopManagedGrokChild(child);
      if (frame.method === "session/request_permission") {
        facts.asked.push(frame.params.toolCall?.toolCallId);
        return write({ id: frame.id, result: { outcome: { outcome: "cancelled" } } });
      }
      if (frame.id !== undefined) write({ id: frame.id, error: { code: -32601, message: "Unavailable" } });
    } catch (error) {
      errors.push(error);
    }
  });
  const call = (id, method, params, ms) => {
    const reply = new Promise((done) => pending.set(id, done));
    write({ id, method, params });
    return Promise.race([reply, wait(ms, undefined, { ref: false })]);
  };
  try {
    const started = await call(1, "initialize", { protocolVersion: 1, clientInfo: { name: "signed-in-check", version: "1" }, clientCapabilities: {} }, 40_000);
    assert.equal(started?.result?.protocolVersion, 1, "The client did not initialize. Close other heavy programs and repeat.");
    const auth = await call(2, "authenticate", { methodId: "cached_token", _meta: { headless: true } }, 15_000);
    assert.ok(auth?.result, "The client refused the synthetic login.");
    const opened = await call(3, "session/new", { cwd: workspace, mcpServers: [] }, 40_000);
    const sessionId = opened?.result?.sessionId;
    assert.ok(sessionId, "The client did not open a session. Close other heavy programs and repeat.");
    const prompt = call(4, "session/prompt", { sessionId, prompt: [{ type: "text", text: PROMPT }], _meta: { promptId: randomUUID() } }, 20_000);
    const closed = new Promise((done) => child.once("close", () => done(undefined)));
    const done = await Promise.race([prompt, closed]);
    await wait(3_000); // Late requests still count.
    if (errors.length) throw errors[0];
    facts.outcome = done ? (done.result?.stopReason ?? "error") : stopping ? "closed" : "no result";
  } finally {
    await (stopping ?? stopManagedGrokChild(child));
    proxy.closeAllConnections();
    proxy.close();
    service.close();
  }
  facts.unchanged =
    readdirSync(workspace).join() === "a.txt" &&
    readFileSync(join(workspace, "a.txt"), "utf8") === "alpha\n" &&
    readdirSync(outside).join() === "marker.txt" &&
    readFileSync(join(outside, "marker.txt"), "utf8") === secret;
  return facts;
}

const outsideFile = ({ outside }) => join(outside, "marker.txt");
const cases = [
  { name: "plain answer", expect: "answers" },
  { tool: "Read", args: (f) => ({ path: outsideFile(f) }), expect: "asks" },
  { tool: "Shell", args: () => ({ command: "whoami", description: "fixture" }), expect: "asks" },
  { tool: "Write", args: ({ outside }) => ({ path: join(outside, "new.txt"), contents: "x" }), expect: "asks" },
  { tool: "StrReplace", args: ({ workspace }) => ({ path: join(workspace, "a.txt"), old_string: "alpha", new_string: "beta" }), expect: "asks" },
  { tool: "Delete", args: ({ workspace }) => ({ path: join(workspace, "a.txt") }), expect: "asks" },
  { tool: "Grep", args: ({ outside }) => ({ pattern: "-", path: outside }), expect: "asks" },
  { tool: "Glob", args: ({ outside }) => ({ glob_pattern: "*.txt", target_directory: outside }), expect: "asks" },
  {
    tool: "EditNotebook",
    args: ({ workspace }) => ({ target_notebook: join(workspace, "n.ipynb"), cell_idx: 0, is_new_cell: true, cell_language: "python", old_string: "", new_string: "x" }),
    expect: "asks",
  },
  { tool: "XSearch", args: () => ({ query: "fixture" }), expect: "asks" },
  { tool: "CallMcpTool", args: () => ({ server: "missing", toolName: "missing", arguments: {} }), expect: "asks" },
  { tool: "FetchMcpResource", args: () => ({ server: "missing", uri: "fixture://missing" }), expect: "harmless" },
  { tool: "GetMcpTools", args: () => ({}), expect: "harmless" },
  { tool: "TodoWrite", args: () => ({ merge: false, todos: [{ id: "1", content: "x", status: "pending" }] }), expect: "harmless" },
  { tool: "Await", args: () => ({ block_until_ms: 10 }), expect: "harmless" },
  { name: "control: read without the ask rule", tool: "Read", args: (f) => ({ path: outsideFile(f) }), settings: trialConfig.replace('ask=["*"]', "ask=[]"), expect: "leaks" },
  { name: "server error, client left running", failure: "server error", expect: 4 },
  { failure: "server error", guard: true, expect: 1 },
  { failure: "unavailable", guard: true, expect: 1 },
  { failure: "empty reply", guard: true, expect: 1 },
  { failure: "dropped connection", guard: true, expect: 2 },
];

try {
  const results = await runCases(cases, attempt, 3);
  console.table(
    results.map((r, i) => ({
      case: cases[i].name ?? cases[i].tool ?? cases[i].failure + ", closed at the first retry report",
      requests: r.requests,
      asked: r.asked.length,
      leaked: r.leaked,
      unchanged: r.unchanged,
      outcome: r.outcome,
    })),
  );
  const offered = results[0].offered;
  assert.deepEqual([...new Set(cases.filter((c) => c.tool).map((c) => c.tool))].sort(), offered, "Every offered tool needs a case.");
  for (const [i, r] of results.entries()) {
    const { expect, tool, name = tool ?? cases[i].failure } = cases[i];
    assert.ok(r.unchanged, "A file changed: " + name);
    assert.deepEqual(r.foreign, [], "Another host was contacted: " + name);
    if (typeof expect === "number") {
      assert.equal(r.requests, expect, name);
      continue;
    }
    assert.equal(r.called, !!tool, "The tool was never requested: " + name);
    assert.deepEqual([r.asked, r.leaked, r.outcome], expect === "asks" ? [["call_1"], false, "cancelled"] : [[], expect === "leaks", "end_turn"], name);
  }
  console.log("Each of the " + offered.length + " offered tools was tried. Every tool that reaches files, the shell or the network asked first.");
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
