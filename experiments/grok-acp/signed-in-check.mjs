// Runs a real Unified client that believes it is signed in through Cursor.
// The login has invented tokens and every connection ends at a local stand-in,
// so nothing reaches Cursor or xAI. Checks which tools ask first on this route,
// and how many requests one prompt causes when the service fails or stalls. The failure
// cases marked "launcher" run the installed trial's own launcher, adapter and
// shutdown with a throwaway ledger and an invented review.
// The message layouts below were read from build 2.0.15. Hosted behavior,
// billing and remotely switched features remain unproven.
// Pass a second argument to run only the cases whose name contains it.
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
import { PassThrough } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { Billing } from "../../src/billing.ts";
import { openDb } from "../../src/db.ts";
import { profileQuery } from "../../src/execution-profile.ts";
import { installedAccount } from "../../src/grok-installed.ts";
import { grokStdioArguments, prepareLoopbackJob } from "../../src/grok-loopback.ts";
import { GROK_BUILD } from "../../src/grok-managed.ts";
import { operations, releaseProfile, releaseSchema, trialConfig, trialPrompt, trialReply } from "../../src/grok-native-policy.ts";
import { privateEnvironment } from "../../src/grok-native-process.ts";
import { grokPipeSession } from "../../src/grok-native-session.ts";
import { spawnGrokClient, stopManagedGrokChild } from "../../src/grok-process.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { Registry } from "../../src/registry/registry.ts";
import { LaunchSlot } from "../../src/session-launcher.ts";
import { qualifiedExecutable, runCases } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2] && resolve(process.argv[2]));
const MODEL = "grok-4.6";
const PROMPT = "Fixture prompt for the signed-in check.";
const USER = "auth0|user_SYNTHETIC";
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
  // The service accepts the request and never answers.
  silence: () => {},
};

// The only model the stand-in lists. Without a list the client opens on Auto.
const models = JSON.stringify({
  models: [
    {
      name: MODEL,
      clientDisplayName: "Grok 4.6",
      contextTokenLimit: 256_000,
      parameterDefinitions: [],
      variants: [{ parameterValues: [], displayName: "Grok 4.6", isDefaultNonMaxConfig: true, isDefaultMaxConfig: true }],
    },
  ],
});

/** Reads whole messages from its own copy of the client's output. */
function onRetryReport(child, report) {
  createInterface({ input: child.stdout.pipe(new PassThrough()) }).on("line", (line) => {
    if (JSON.parse(line).params?.update?.sessionUpdate === "retry_state") report();
  });
}

/** The installed trial from consent to shutdown. Only the review and what the client connects to are invented. */
async function throughLauncher({ home, workspace, start, facts, launcher: script }) {
  const db = openDb(":memory:");
  const registry = new Registry(db);
  const billing = new Billing(db);
  const integrations = new Integrations({ billing });
  const release = Object.freeze(
    releaseSchema.parse({
      installation: executable,
      home,
      workspace,
      version: "2.0.15",
      build: GROK_BUILD.sha256,
      model: MODEL,
      account: USER,
      tenant: "fixture",
      expires: Date.now() + 600_000,
      file: "1".repeat(64),
      signIn: "2".repeat(64),
      directories: "3".repeat(64),
    }),
  );
  const { identity, base, descriptor } = releaseProfile(release);
  for (const operation of operations)
    registry.observe({
      ...profileQuery(descriptor, operation),
      value: true,
      validUntil: release.expires,
      source: { kind: "qualification", id: "native-review/1", locator: "fixture" },
      evidence: "fixture",
    });
  const account = installedAccount(
    release,
    identity,
    () => true,
    () => JSON.parse(readFileSync(join(home, ".grok", "auth.json"), "utf8")),
  );
  let child;
  let ended;
  const { launcher } = grokPipeSession({ db, registry, integrations, slot: new LaunchSlot(), changed() {}, identity, funding: "provider" }, account, {
    release,
    installation: executable,
    harness: base.harness,
    disclosure: base.disclosure,
    async open() {
      child = await start();
      onRetryReport(child, () => (facts.reported ??= performance.now()));
      ended = once(child, "close").then(() => {
        facts.ended = performance.now();
      });
      return { input: child.stdin, output: child.stdout };
    },
    async stop() {
      if (child) await stopManagedGrokChild(child);
    },
  });
  try {
    const targets = [{ id: launcher.info.id, billing: launcher.billing }];
    const rule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
    const refused = billing.change({ kind: "user" }, { provider: "grok", revision: billing.view(targets).revision, rule, acceptProviderBilling: true }, targets);
    assert.equal(refused, undefined);
    const revision = () => launcher.view(true).profile.revision;
    await launcher.decide({ revision: revision(), accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
    await launcher.open(workspace, revision());
    const route = integrations.get("grok-acp");
    const [session] = route.workbench.list(1);
    const id = session.sessionId;
    const sent = await route.replies.send(id, trialPrompt);
    assert.ok("id" in sent, "The launcher refused the trial prompt.");
    facts.sent = performance.now();
    const until = async (done) => {
      for (const limit = Date.now() + 20_000; !done(); await wait(20)) assert.ok(Date.now() < limit, "Timed out: " + script);
    };
    // For a failure nothing here stops the client. The adapter has to.
    // A stalled turn is left alone as well. Only the trial's 30-second turn limit ends it.
    if (script === "fails" || script === "stalls") await Promise.race([ended, wait(script === "stalls" ? 50_000 : 20_000, undefined, { ref: false })]);
    else {
      if (script === "cancels") {
        await until(() => route.workbench.conversation(id, 5).some((item) => item.text?.includes("Partial")));
        const asked = performance.now();
        const stop = await route.interrupt.request(id);
        assert.ok("id" in stop, "The launcher refused to stop the turn.");
        await until(() => route.interrupt.status(id, stop.id)?.state === "stopped" && facts.dropped);
        facts.cancelMs = Math.round(facts.dropped - asked);
      }
      await until(() => route.workbench.footer(route.workbench.list(1)[0]).kind === "readonly");
      assert.ok("error" in (await route.replies.send(id, trialPrompt)), "The launcher accepted a second prompt.");
    }
    await wait(3_000); // Late requests still count.
    // After closing, the adapter gives its own reason. A crash or a time limit reads differently.
    facts.outcome = facts.ended ? "closed: " + route.workbench.footer({ ...session, reachable: false }).title : route.workbench.footer(route.workbench.list(1)[0]).title;
  } finally {
    await launcher.shutdown();
    // Resolves only when the whole Windows job has ended.
    await Promise.race([ended, wait(5_000, undefined, { ref: false })]);
    db.close();
  }
  assert.ok(facts.ended, "The client was still running after Close.");
}

const only = process.argv[3];
const certificates = certificate();

async function attempt({ tool, args, failure, launcher, until = Infinity, settings = trialConfig }) {
  const root = mkdtempSync(join(scratch, "run-"));
  const [home, workspace, job, outside] = ["home", "workspace", "job", "outside"].map((d) => join(root, d));
  for (const d of [join(home, ".grok"), workspace, job, outside]) mkdirSync(d, { recursive: true });
  const secret = randomUUID();
  writeFileSync(join(workspace, "a.txt"), "alpha\n");
  writeFileSync(join(outside, "marker.txt"), secret);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 7200;
  const token = (kind) => [encode({ alg: "none" }), encode({ sub: USER, kind, exp }), "invented"].join(".");
  const login = {
    key: token("access"),
    auth_mode: "oidc",
    create_time: new Date().toISOString(),
    user_id: USER,
    email: null,
    coding_data_retention_opt_out: true,
    refresh_token: token("refresh"),
    expires_at: new Date(exp * 1000).toISOString(),
    oidc_issuer: "https://cursor.com",
  };
  writeFileSync(join(home, ".grok", "auth.json"), JSON.stringify({ "cursor::session": login }));
  writeFileSync(join(home, ".grok", "config.toml"), settings);
  const facts = { requests: 0, turns: 0, asked: [], offered: [], called: false, leaked: false, foreign: [], times: [] };
  let enough;
  const reached = new Promise((done) => (enough = done));
  const errors = [];

  function infer(req, res) {
    let rest = Buffer.alloc(0);
    let opened = false;
    let carriesTurn = false;
    // The turn's connection closing counts as dropping it too.
    res.once("close", () => {
      if (carriesTurn) facts.dropped ??= performance.now();
    });
    const send = (body) => res.write(envelope(body));
    function invoke(call) {
      const id = call[1][0].toString();
      const request = decode(call[2][0]);
      const offered = (request[2] ?? []).map((t) => decode(t)[1][0].toString()).sort();
      const part = (body) => send(message([3, message([1, id], [2, body])]));
      const turn = offered.length > 1; // The other request writes the session title.
      if (turn) {
        carriesTurn = true;
        facts.turns++;
        if (!facts.called) facts.offered = offered;
        facts.leaked ||= (request[1] ?? []).some((m) => m.includes(secret));
      }
      if (turn && tool && !facts.called) {
        facts.called = true;
        part(message([2, message([1, "call_1"], [2, tool], [3, JSON.stringify(args({ workspace, outside }))], [4, 1])]));
      } else part(message([1, message([1, launcher === "cancels" ? "Partial" : launcher ? trialReply : "Finished."])]));
      if (turn && (launcher === "cancels" || launcher === "stalls")) return; // Never finishes on its own.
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
            facts.times.push(performance.now());
            if (facts.requests >= until) enough();
            if (failure) return FAILURES[failure](res);
            res.writeHead(200, { "content-type": "application/connect+proto" });
            send(runReady);
          }
          if (frame[2]) invoke(decode(frame[2][0]));
          if (carriesTurn && (frame[3] || frame[4])) facts.dropped ??= performance.now();
          if (frame[4]) res.end(envelope(Buffer.from("{}"), 2));
        }
      } catch (error) {
        errors.push(error);
        res.destroy();
      }
    });
  }
  const service = http2.createSecureServer({ ...certificates, allowHTTP1: true }, (req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    if (req.url.split("?")[0].endsWith("/RunInference")) return infer(req, res);
    req.resume();
    if (req.url.split("?")[0].endsWith("/AvailableModels")) return res.writeHead(200, { "content-type": "application/json" }).end(models);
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
  const start = async () =>
    spawnGrokClient(await prepareLoopbackJob(job, env), executable, ["--tools", "", ...grokStdioArguments(MODEL, 1, job)], { cwd: workspace, env });
  const finish = () => {
    proxy.closeAllConnections();
    proxy.close();
    service.close();
    facts.unchanged =
      readdirSync(workspace).join() === "a.txt" &&
      readFileSync(join(workspace, "a.txt"), "utf8") === "alpha\n" &&
      readdirSync(outside).join() === "marker.txt" &&
      readFileSync(join(outside, "marker.txt"), "utf8") === secret;
  };
  if (launcher) {
    try {
      await throughLauncher({ home, workspace, start, facts, launcher });
      if (errors.length) throw errors[0];
    } finally {
      finish();
    }
    return facts;
  }
  const child = await start();
  child.stdin.on("error", () => {});
  const pending = new Map();
  const write = (frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const frame = JSON.parse(line);
      if (frame.id !== undefined && !frame.method) return pending.get(frame.id)?.(frame);
      if (frame.params?.update?.sessionUpdate === "retry_state") facts.reported ??= performance.now();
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
    assert.equal(opened.result.models?.currentModelId, MODEL, "The client did not select the listed model.");
    const prompt = call(4, "session/prompt", { sessionId, prompt: [{ type: "text", text: PROMPT }], _meta: { promptId: randomUUID() } }, 20_000);
    const done = await Promise.race([prompt, reached]);
    if (facts.requests >= until) return facts;
    await wait(3_000); // Late requests still count.
    if (errors.length) throw errors[0];
    facts.outcome = done ? (done.result?.stopReason ?? "error") : "no result";
  } finally {
    await stopManagedGrokChild(child);
    finish();
  }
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
  { name: "left running: server error", failure: "server error", expect: 4 },
  // Stopped at the second request. These only time the resend.
  { name: "left running: unavailable", failure: "unavailable", until: 2, expect: 2 },
  { name: "left running: empty reply", failure: "empty reply", until: 2, expect: 2 },
  { name: "left running: dropped connection", failure: "dropped connection", until: 2, expect: 2 },
  { name: "launcher: server error", failure: "server error", launcher: "fails", expect: 1 },
  { name: "launcher: unavailable", failure: "unavailable", launcher: "fails", expect: 1 },
  { name: "launcher: empty reply", failure: "empty reply", launcher: "fails", expect: 1 },
  { name: "launcher: expected answer", launcher: "answers", expect: 2, says: /returned the expected text/ },
  { name: "launcher: cancel a running turn", launcher: "cancels", expect: 2, says: /cancelled the turn/ },
  { name: "launcher: dropped connection", failure: "dropped connection", launcher: "fails", expect: 2 },
  // Nothing stops these two. Connector's own time limit has to, and no request may follow.
  { name: "launcher: partial answer, then nothing until the time limit", launcher: "stalls", expect: 2, says: /^closed: Managed Grok reached its overall time limit/ },
  // The stand-in never reads this request, so it recognizes no turn.
  { name: "launcher: silent service until the time limit", failure: "silence", launcher: "stalls", expect: 1, turns: 0, says: /^closed: Managed Grok reached its overall time limit/ },
];

if (only) cases.splice(0, cases.length, ...cases.filter((c) => (c.name ?? c.tool).includes(only)));
assert.ok(cases.length, "No case has that name.");

try {
  // Let every client stop before reporting a failure or removing its files.
  const results = await runCases(cases, (c) => attempt(c).catch((error) => ({ error })), 4);
  const failed = results.findIndex((r) => r.error);
  if (failed >= 0) throw Error("Failed: " + (cases[failed].name ?? cases[failed].tool), { cause: results[failed].error });
  console.table(
    results.map((r, i) => ({
      case: cases[i].name ?? cases[i].tool,
      requests: r.requests,
      asked: r.asked.length,
      leaked: r.leaked,
      unchanged: r.unchanged,
      outcome: r.outcome?.slice(0, 40),
      // From the first retry report to the second request, and to the client's end.
      // cancelMs runs from the owner's Stop to the client dropping the model request.
      resendMs: r.reported && r.times[1] ? Math.round(r.times[1] - r.reported) : undefined,
      cancelMs: r.cancelMs,
      closeMs: r.reported && r.ended ? Math.round(r.ended - r.reported) : undefined,
      // From the prompt to the client's end, where only a time limit ended it.
      limitMs: cases[i].launcher === "stalls" && r.ended ? Math.round(r.ended - r.sent) : undefined,
    })),
  );
  const offered = results[0].offered;
  if (!only) assert.deepEqual([...new Set(cases.filter((c) => c.tool).map((c) => c.tool))].sort(), offered, "Every offered tool needs a case.");
  for (const [i, r] of results.entries()) {
    const { expect, launcher, tool, name = tool ?? cases[i].failure } = cases[i];
    assert.ok(r.unchanged, "A file changed: " + name);
    assert.deepEqual(r.foreign, [], "Another host was contacted: " + name);
    if (typeof expect === "number") {
      assert.equal(r.requests, expect, name);
      if (cases[i].launcher) assert.match(r.outcome, cases[i].says ?? /^closed: The request failed\. Connector closed Grok before it could keep resending/, name);
      if (launcher === "fails") assert.ok(r.reported && r.ended > r.reported, "Closed without a retry report: " + name);
      // Closed in time only if the report came before any second request.
      if (launcher === "fails" && expect === 1) assert.ok(r.times[0] < r.reported, name);
      if (cases[i].says) assert.equal(r.turns, cases[i].turns ?? 1, name);
      // A stalled request is not a failure the client reports, and the limit is the trial's 30 seconds.
      if (launcher === "stalls") assert.ok(r.reported === undefined && r.ended - r.sent > 25_000 && r.ended - r.sent < 40_000, "Not closed by the turn limit: " + name);
      continue;
    }
    assert.equal(r.called, !!tool, "The tool was never requested: " + name);
    assert.deepEqual([r.asked, r.leaked, r.outcome], expect === "asks" ? [["call_1"], false, "cancelled"] : [[], expect === "leaks", "end_turn"], name);
  }
  if (!only) console.log("Each of the " + offered.length + " offered tools was tried. Every tool that reaches files, the shell or the network asked first.");
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
