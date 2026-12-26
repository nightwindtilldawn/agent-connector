import "./empty-homes.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { installedDesktopPeer, type DesktopPeer } from "../src/antigravity-replies.ts";
import { AntigravityChannel } from "../src/antigravity-channel.ts";
import { desktopProbe, idleStatement, probeText } from "../src/antigravity-probe.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Projects } from "../src/messaging/projects.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { antigravityDesktopServer, antigravityHelper } from "../src/agents/native-locations.ts";
import { workbenchIntegrations } from "../src/messaging/integrations/index.ts";
import { before, test, type TestContext } from "node:test";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { Billing } from "../src/billing.ts";
import { inspectClient } from "../src/client-compatibility.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { antigravityIntegration, scriptedDesktop } from "../src/messaging/integrations/antigravity.ts";
import { sample } from "./fixtures/sample-client.ts";
import { once } from "node:events";
import { config } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { conversationView } from "../src/queries.ts";
import { clientView } from "../src/registry/client-view.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { stats } from "../src/stats.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

const desktop = "antigravity-desktop";
const owner = { kind: "user" } as const;
const delegated = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };

test("Desktop passive diagnostics follow image replacement without qualifying execution, ACP or billing", async (t) => {
  const f = sample(t);
  const adapter = { ...clientAdapters.find((a) => a.channel === desktop)!, locate: async () => f.machine.file };
  f.machine.file = "C:\\mock\\language_server.exe";
  const inspect = (digest?: string) => inspectClient(f.db, adapter, f.signal.signal, digest, f.checks);
  await assert.rejects(inspect(), /Unverified/);
  f.machine.publisher = "Google LLC";
  const first = await inspect();
  assert.equal(first.stageIntegrity, true);
  const installed = clientView(f.registry).installations.find((i) => i.harness === desktop + "/image");
  assert.equal(installed?.state, "recorded");
  assert.equal(installed?.version, "unreported");
  assert.equal(first.isolatedVersion, null);
  await assert.rejects(inspect(first.sha256), /authorization/);
  f.machine.id = "replacement";
  f.machine.sha = "d".repeat(64);
  const second = await inspect();
  assert.notEqual(second.identity, first.identity);
  assert.equal(f.counts.stage, 2);
  assert.equal(f.counts.runs, 0);
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
  const operations = f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0].source.id);
  assert.deepEqual(new Set(operations), new Set(["isolated/image-x64/1", "isolated/stage-integrity/1"]));
  const local = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = join(tmpdir(), randomUUID());
  try {
    const missing = clientAdapters.find((a) => a.channel === desktop)!;
    await assert.rejects(inspectClient(f.db, missing, f.signal.signal, undefined, f.checks), /unavailable/);
  } finally {
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
  }
  assert.equal(clientView(f.registry).installations.find((i) => i.harness === desktop + "/image")?.state, "retired");
  f.machine.current = false;
  await assert.rejects(inspect());
});

function fixture(t: TestContext) {
  const { db } = sample(t);
  const policy = new Billing(db);
  const sent: string[] = [];
  const scope = { current: (id: string): boolean => id === "one" };
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "desktop-owner-")));
  const index = join(dir, "conversation_summaries.db");
  const history = new DatabaseSync(index);
  t.after(() => {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });
  history.exec(
    "CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time); INSERT INTO conversation_summaries VALUES ('one','Example','','[]',NULL),('two','Other','','[]',NULL); CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id,chunk_index,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets);",
  );
  const root = (session: string) => join(dir, "brain", session, ".system_generated");
  for (const id of ["one", "two"]) {
    mkdirSync(join(root(id), "messages"), { recursive: true });
    mkdirSync(join(root(id), "logs"));
    writeFileSync(join(root(id), "logs", "transcript.jsonl"), "");
  }
  const now = { ms: 0 };
  const ack = { session: "one", prompt: "", message: randomUUID() as string, finished: false };
  const peer: DesktopPeer = {
    index,
    authorized: (id) => scope.current(id),
    turnActive: () => false,
    submit(_id, prompt, text) {
      sent.push(text);
      ack.prompt = prompt;
    },
    receipt: () => ack,
  };
  function evidence({
    session = "one",
    message = ack.message,
    step = 1,
    text = "hello",
    timestamp = new Date().toISOString(),
    log = true,
    file = true,
    recipient = "",
  } = {}) {
    if (file)
      writeFileSync(
        join(root(session), "messages", message + ".json"),
        JSON.stringify({
          recipient: recipient || session,
          content: text,
          timestamp,
          sourceMetadata: { sidecar: { sidecarId: "agent-connector-replies" } },
        }),
      );
    if (log)
      appendFileSync(
        join(root(session), "logs", "transcript.jsonl"),
        JSON.stringify({
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          step_index: step,
          content: "<SYSTEM_MESSAGE>\n[Message] timestamp=" + timestamp + " sender=system priority=HIGH content=" + text + "\n</SYSTEM_MESSAGE>",
        }) + "\n",
      );
  }
  const integration = scriptedDesktop(db, peer, () => now.ms);
  const acp = { id: "antigravity-acp", billing: { provider: "antigravity-cli", providerManaged: true, ownerLaunch: true } } as const;
  const integrations = new Integrations({ billing: policy }).register(integration).register(acp);
  const all = integrations.all();
  const change = (provider: string, enabled: boolean) =>
    assert.equal(
      policy.change(
        owner,
        {
          revision: policy.view(all).revision,
          provider,
          rule: enabled ? delegated : null,
          ...(enabled && { acceptProviderBilling: true }),
        },
        all,
      ),
      undefined,
    );
  const route = integrations.get("antigravity")!;
  const send = (id = "one") => route.replies!.send(id, "hello");
  return { db, policy, route, acp, integrations, scope, change, send, sent, peer, dir, history, evidence, ack, now };
}

test("Desktop is owner reply only and the ordinary engine has no opt-in", async (t) => {
  const f = fixture(t);
  f.change(desktop, true);
  assert.throws(() => scriptedDesktop(f.history, f.peer), /in-memory ledger/);
  const ordinary = f.policy.guard(antigravityIntegration(new ClaudeChannel("unused")));
  for (const i of [ordinary, f.route]) {
    assert.ok(i.replies);
    for (const key of ["identity", "sessions", "delivery", "tools", "interrupt", "projectTrust"] as const) assert.equal(i[key], undefined);
    assert.equal(i.workbench?.nativeStart, undefined);
  }
  assert.equal(ordinary.billing?.providerManaged, undefined);
  assert.ok("error" in (await ordinary.replies!.send("one", "hello")));
  assert.equal(f.route.workbench?.desktopOnly, true);
  assert.ok(f.policy.admitQueue(desktop, "delivery", f.route.billing!));
  assert.ok(f.policy.admitQueue(desktop, "question", f.route.billing!));
  assert.ok("error" in (await f.send("other")));
  assert.equal(f.sent.length, 0);
});

test("Desktop and ACP require independent overrides, fresh authorization and an unchanged revision", async (t) => {
  const f = fixture(t);
  const acpReady = () => f.policy.providerReady("antigravity-cli", f.acp.billing);
  for (const mode of ["strict", "monitored", "subscription"]) {
    const all = f.integrations.all();
    assert.equal(
      f.policy.change(
        owner,
        {
          revision: f.policy.view(all).revision,
          provider: null,
          rule: { mode, monthlyCents: 100, taskCents: 60, stopPercent: 80, sources: ["credits"] },
          ...(mode === "monitored" && { acceptOvershoot: true }),
        },
        all,
      ),
      undefined,
    );
    assert.ok("error" in (await f.send()));
  }
  f.change("antigravity-cli", true);
  assert.ok(acpReady());
  assert.ok("error" in (await f.send()));
  f.change("antigravity-cli", false);
  f.change(desktop, true);
  assert.equal(acpReady(), false);
  assert.ok("id" in (await f.send()));
  f.evidence();
  f.ack.finished = true;
  assert.equal(f.route.replies!.status("one", f.ack.prompt)?.state, "started");
  f.scope.current = () => false;
  assert.ok("error" in (await f.send()));
  f.scope.current = () => {
    f.change(desktop, false);
    f.change(desktop, true);
    return true;
  };
  assert.ok("error" in (await f.send()));
  assert.deepEqual(f.sent, ["hello"]);
});

test("Desktop waits for a fresh step, matching receipt and terminal idle before another reply", async (t) => {
  const f = fixture(t);
  f.change(desktop, true);
  const replies = f.route.replies!;
  for (const text of ["", " /clear", "!shell", " @file", "a\0b", "x".repeat(8001)]) assert.ok("error" in (await replies.send("one", text)));
  for (const state of [true, "unknown"] as const) {
    f.peer.turnActive = () => state;
    assert.ok("error" in (await f.send()));
  }
  f.peer.turnActive = () => false;
  const sent = await f.send();
  assert.ok("id" in sent);
  const status = () => replies.status("one", sent.id)!.state;
  assert.equal(replies.status("two", sent.id), undefined);
  assert.equal(status(), "taken");
  assert.ok("error" in (await f.send()));
  f.evidence();
  assert.equal(status(), "started");
  assert.ok("error" in (await f.send()));
  f.peer.turnActive = () => true;
  f.ack.finished = true;
  assert.ok("error" in (await f.send()));
  f.peer.turnActive = () => false;
  assert.ok("id" in (await f.send()));
  assert.equal(status(), "started");
  assert.deepEqual(f.sent, ["hello", "hello"]);
});

for (const failure of [
  "heartbeat",
  "no log",
  "no file",
  "wrong session",
  "recipient",
  "prompt",
  "message",
  "text",
  "old",
  "old log",
  "preexisting",
  "duplicate text",
  "duplicate step",
  "submission threw",
]) {
  test("Desktop never confirms or replays uncertain delivery: " + failure, async (t) => {
    const f = fixture(t);
    f.change(desktop, true);
    if (failure === "preexisting") f.evidence();
    if (failure === "old log") f.evidence({ file: false });
    if (failure === "submission threw")
      f.peer.submit = (_id, prompt, text) => {
        f.sent.push(text);
        f.ack.prompt = prompt;
        throw Error("ambiguous");
      };
    const sent = await f.send();
    assert.ok("id" in sent);
    const replies = f.route.replies!;
    const status = () => replies.status("one", sent.id)!;
    const timestamp = new Date().toISOString();
    switch (failure) {
      case "wrong session":
        f.evidence({ session: "two" });
        break;
      case "recipient":
        f.evidence({ recipient: "two" });
        break;
      case "prompt":
        f.evidence();
        f.ack.prompt = randomUUID();
        break;
      case "message":
        f.evidence();
        f.ack.message = randomUUID();
        break;
      case "text":
        f.evidence({ text: "other" });
        break;
      case "old":
        f.evidence({ timestamp: "2024-01-01T00:00:00Z" });
        break;
      case "old log":
        f.evidence({ log: false });
        break;
      case "preexisting":
        f.evidence({ step: 2 });
        break;
      case "no log":
        f.evidence({ log: false });
        break;
      case "no file":
        f.evidence({ file: false });
        break;
      case "duplicate text":
        f.evidence({ timestamp });
        f.evidence({ timestamp, message: randomUUID(), log: false });
        break;
      case "duplicate step":
        f.evidence({ timestamp });
        f.evidence({ timestamp, file: false, step: 2 });
        break;
    }
    f.ack.finished = true;
    assert.equal(status().state, "taken");
    f.now.ms = 15000;
    assert.equal(status().state, "refused");
    assert.match(status().reason!, /unconfirmed/);
    f.evidence({ step: 3 });
    assert.equal(status().state, "refused");
    assert.ok("error" in (await f.send()));
    f.now.ms += 600000;
    replies.tidy!();
    assert.equal(replies.status("one", sent.id), undefined);
    assert.ok("error" in (await f.send()));
    assert.deepEqual(f.sent, ["hello"]);
  });
}

async function desktopHttp(t: TestContext, f: ReturnType<typeof fixture>, integrations = f.integrations) {
  const old = { ...config };
  const homes = { ANTIGRAVITY_HOME: f.dir, GROK_BOT_DIR: join(f.dir, "empty") };
  const previous = Object.entries(homes).map(([name]) => [name, process.env[name]] as const);
  Object.assign(process.env, homes);
  Object.assign(config, { claudeHome: f.dir, grokHome: f.dir, codexHome: f.dir, dataDir: f.dir, dshHome: f.dir });
  t.after(() => {
    Object.assign(config, old);
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const engine = new Engine(f.db, []);
  const port = await freePort();
  const agentKey = randomUUID();
  const projects = new Projects(f.db),
    access = new AgentAccess(f.db);
  const server = startServer({
    db: f.db,
    port,
    engine,
    requests: new Requests(),
    integrations,
    messaging: {
      agentKey: () => agentKey,
      grants: new Grants(),
      bindLimiter: new BindLimiter(),
      projects,
      access,
      tools: new AgentTools(),
      messenger: new Messenger(f.db, integrations, { projects, access }),
    },
    webDir: f.dir,
    dataDir: f.dir,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + port;
  const call = (path: string, body?: object, browser?: Record<string, string>) => {
    const init = { headers: { origin, "content-type": "application/json", ...browser }, ...(body && { method: "POST", body: JSON.stringify(body) }) };
    return fetch(origin + path, browser ? init : wb(init));
  };
  const bind = "b".repeat(64);
  const { code } = await (await call("/api/v1/workbench/pair-codes", {})).json();
  const pair = await call("/api/v1/workbench/pair", { code, bind }, {});
  assert.equal(pair.status, 200);
  const browser = { cookie: pair.headers.get("set-cookie")!.split(";")[0], "x-workbench-bind": bind };
  const key = "antigravity:one";
  const path = "/api/sessions/" + encodeURIComponent(key);
  return { call, browser, key, path, engine, agentKey };
}

test("Desktop HTTP exchange stays owner-only across revocation, preserves history, statistics and index refresh", { timeout: 12000 }, async (t) => {
  const f = fixture(t);
  const { call, browser, key, path, engine, agentKey } = await desktopHttp(t, f);
  const send = () => call(path + "/reply", { text: "hello" });
  const open = async () => (await call(path)).json();
  assert.equal((await send()).status, 409);
  f.change(desktop, true);
  assert.deepEqual(await (await call("/api/sessions", undefined, browser)).json(), []);
  // A key without a separator must not resolve by discarding its last character.
  f.history.exec("INSERT INTO conversation_summaries VALUES ('antigravityx','Private','','[]',NULL)");
  assert.equal((await call("/api/sessions/antigravityx/conversation", undefined, browser)).status, 404);
  f.history.exec("DELETE FROM conversation_summaries WHERE conversation_id='antigravityx'");
  for (const suffix of ["", "/conversation"]) assert.equal((await call(path + suffix, undefined, browser)).status, 404);
  assert.equal((await call(path + "/reply", { text: "hello" }, browser)).status, 403);
  assert.equal((await call("/api/v1/agent/tools", undefined, { "x-agent-key": agentKey })).status, 200);
  assert.equal((await call(path + "/reply", { text: "hello" }, { "x-agent-key": agentKey })).status, 401);
  assert.equal((await call("/api/sessions/antigravity%3Atwo/reply", { text: "hello" })).status, 409);
  assert.deepEqual(f.sent, []);
  const sessions = await (await call("/api/sessions")).json();
  assert.equal(sessions.length, 2);
  assert.equal((await open()).reply.kind, "composer");
  assert.deepEqual(await (await call(path + "/conversation")).json(), []);
  // Change the registration while the send is inside its authorization check.
  // The request must lose its authority before it can reach submit.
  let lostOwner: boolean | undefined;
  f.peer.authorized = (session, check) => {
    if (!check?.(session)) return false;
    const source = f.route.workbench!;
    source.desktopOnly = false;
    try {
      lostOwner = !check(session);
      return !lostOwner;
    } finally {
      source.desktopOnly = true;
    }
  };
  assert.equal((await send()).status, 409);
  assert.equal(lostOwner, true);
  assert.deepEqual(f.sent, []);
  f.peer.authorized = (session, check) => f.scope.current(session) && check?.(session) === true;
  let requestOwner: ((session: string) => boolean) | undefined;
  const submit = f.peer.submit;
  f.peer.submit = (session, prompt, text, check) => {
    requestOwner = check;
    if (!check?.(session) || check("two")) return;
    submit(session, prompt, text);
  };
  const sent = await send();
  assert.equal(sent.status, 200);
  assert.ok(requestOwner);
  assert.equal(requestOwner("one"), false);
  const { id } = await sent.json();
  const receipt = path + "/reply/" + id;
  assert.equal((await call(receipt, undefined, browser)).status, 404);
  const status = async () => (await (await call(receipt)).json()).state;
  assert.equal(await status(), "taken");
  assert.equal((await send()).status, 409);
  assert.equal((await open()).state, "running");
  f.evidence();
  assert.equal(await status(), "started");
  assert.equal((await send()).status, 409);
  f.change(desktop, false);
  f.scope.current = () => false;
  t.mock.timers.tick(3000);
  const stream = (await call("/api/stream")).body!.getReader();
  await stream.read();
  f.history.prepare("INSERT INTO conversations_fts VALUES(?,?,?,?,?,?)").run("one", 0, "", "world", "[]", "[[2,0]]");
  f.ack.finished = true;
  t.mock.timers.tick(3000);
  assert.match(new TextDecoder().decode((await stream.read()).value), /event: change/);
  await stream.cancel();
  assert.equal(await status(), "started");
  assert.equal((await open()).reply.kind, "readonly");
  assert.equal((await send()).status, 409);
  assert.deepEqual(f.sent, ["hello"]);
  const view = await (await call(path + "/conversation?plan=1")).json();
  assert.deepEqual(
    view.items.map((i: { text: string }) => i.text),
    ["hello", "world"],
  );
  assert.equal(view.supported, false);
  assert.deepEqual([view.plan, view.previous, view.run], [null, null, null]);
  assert.deepEqual(conversationView(f.db, engine, key, 300, true), view);
  assert.equal((await (await call(path + "/conversation?limit=1")).json())[0].text, "world");
  const future = new Integrations().register({ id: "future", workbench: { conversation: () => [] } });
  assert.equal(conversationView(f.db, engine, "future:one", 300, true, null, future)?.supported, true);
  f.db
    .prepare(
      "INSERT INTO events (key,session,agent,model,at,input,output,reasoning,cache_read,cache_write) VALUES ('e',?,'antigravity','sample',1000,1,2,0,0,0)",
    )
    .run(key);
  assert.equal(stats(f.db, [0, 2000]).sessions[key].title, "Example");
  assert.equal((await open()).tokens.total, 3);
});

function installedFixture(t: TestContext) {
  const f = fixture(t);
  for (const name of ["ANTIGRAVITY_HOME", "ANTIGRAVITY_CONFIG_DIR", "LOCALAPPDATA"]) {
    const prev = process.env[name];
    process.env[name] = f.dir;
    t.after(() => {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    });
  }
  const helper = antigravityHelper(),
    server = antigravityDesktopServer();
  const channel = new AntigravityChannel(f.dir, 60_000);
  const writeImages = () => {
    for (const path of [helper, server]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "disposable synthetic file, never executed");
    }
  };
  const workerId = randomUUID();
  const signal = (extra: object = {}) =>
    writeFileSync(join(f.dir, "sidecar.json"), JSON.stringify({ at: Date.now(), helper, server, workerId, promptReceipts: true, ...extra }));
  return { f, helper, server, channel, workerId, signal, writeImages };
}

test("installed Desktop peer requires explicit registration and pinned paths, and unknown turns never reach the queue", {
  skip: process.platform !== "win32",
}, async (t) => {
  const { f, helper, server, channel, signal, writeImages } = installedFixture(t);
  const register = (requested = true) =>
    workbenchIntegrations(f.db, { antigravity: channel, ...(requested && { antigravityOwnerReplies: true as const }) }).get("antigravity")!;
  assert.equal(register().billing?.providerManaged, undefined);
  f.change("antigravity-cli", true);
  assert.equal(register().billing?.providerManaged, undefined);
  f.change(desktop, true);
  assert.equal(register().billing?.providerManaged, undefined);
  writeImages();
  signal();
  assert.equal(register(false).billing?.providerManaged, undefined);
  const route = register();
  assert.equal(route.billing?.provider, desktop);
  assert.equal(route.workbench?.desktopOnly, true);
  assert.equal(route.delivery, undefined);
  const revision = f.policy.providerRevision(desktop, route.billing);
  assert.ok(revision !== undefined);
  const create = () => installedDesktopPeer(channel, () => revision === f.policy.providerRevision(desktop, route.billing));
  const peer = create();
  const owner = (session: string) => session === "one";
  assert.equal(peer.authorized("one"), false);
  assert.equal(peer.authorized("two", owner), false);
  assert.equal(peer.authorized("one", owner), true);
  for (const extra of [{ promptReceipts: false }, { at: 1 }, { server: helper }, { helper: server }, { at: Date.now() + 60000 }]) {
    signal(extra);
    assert.equal(peer.authorized("one", owner), false);
  }
  signal();
  assert.equal(peer.turnActive("one"), "unknown");
  assert.throws(() => peer.submit("one", randomUUID(), "blocked", owner), /blocked/);
  assert.ok("error" in (await route.replies!.send("one", "blocked", undefined, owner)));
  assert.equal(existsSync(join(f.dir, "prompts")), false);
  const prompt = randomUUID();
  const message = randomUUID();
  const at = Date.now();
  mkdirSync(join(f.dir, "prompts", "one"), { recursive: true });
  writeFileSync(
    join(f.dir, "prompts", "one", prompt + ".json"),
    JSON.stringify({ session: "one", id: prompt, prompt, message, takenAt: at, submittedAt: at, expiresAt: at + 60000, finished: false }),
  );
  assert.deepEqual(peer.receipt("one", prompt), { session: "one", prompt, message, finished: false });
  assert.equal(peer.receipt("two", prompt), undefined);
  assert.equal(peer.turnActive("one"), "unknown");
  writeFileSync(server, "changed");
  assert.equal(peer.authorized("one", owner), false);
  assert.equal(peer.receipt("one", prompt), undefined);
  const second = create();
  assert.equal(second.authorized("one", owner), true);
  writeFileSync(helper, "changed");
  assert.equal(second.authorized("one", owner), false);
  const third = create();
  assert.equal(third.authorized("one", owner), true);
  f.change(desktop, false);
  assert.equal(third.authorized("one", owner), false);
  f.change(desktop, true);
  assert.equal(third.authorized("one", owner), false);
});

const fixedRequest = { text: probeText, attestation: idleStatement };

function probeFixture(t: TestContext) {
  const setup = installedFixture(t);
  const { f, channel, signal, writeImages } = setup;
  writeImages();
  signal();
  const register = (session = "one") => workbenchIntegrations(f.db, { antigravity: channel, antigravityOwnerReplies: { probe: session } });
  f.change("antigravity-cli", true);
  assert.equal(register().get("antigravity")!.replies!.ownerStatement, undefined);
  f.change(desktop, true);
  const integrations = register();
  const route = integrations.get("antigravity")!;
  assert.equal(route.replies!.ownerStatement, idleStatement);
  assert.equal(route.workbench?.desktopOnly, true);
  assert.equal(route.delivery, undefined);
  assert.equal(route.identity, undefined);
  const audit = () => new AuditLog(f.db).recent().filter((a) => a.action.startsWith("desktop-probe"));
  return { ...setup, register, integrations, route, audit };
}

test("one Desktop probe binds an explicit same-request owner statement, exact text, session and worker", { skip: process.platform !== "win32" }, async (t) => {
  const { f, channel, workerId, register, integrations, audit } = probeFixture(t);
  const { call, path, browser, agentKey } = await desktopHttp(t, f, integrations);
  const send = (body: object = fixedRequest, auth?: Record<string, string>) => call(path + "/reply", body, auth);
  assert.equal((await send(fixedRequest, browser)).status, 403);
  assert.equal((await call("/api/v1/agent/tools", undefined, { "x-agent-key": agentKey })).status, 200);
  assert.equal((await send(fixedRequest, { "x-agent-key": agentKey })).status, 401);
  assert.equal((await send(fixedRequest, { authorization: "Bearer " + agentKey })).status, 401);
  for (const bad of [
    { text: probeText },
    { text: probeText, attestation: true },
    { ...fixedRequest, attestation: idleStatement + " " },
    { ...fixedRequest, extra: true },
  ])
    assert.equal((await send(bad)).status, 403);
  assert.equal((await send({ ...fixedRequest, text: probeText + "\n" })).status, 409);
  assert.equal((await call("/api/sessions/antigravity%3Atwo/reply", fixedRequest)).status, 409);
  assert.equal(existsSync(join(f.dir, "prompts")), false);
  assert.deepEqual(audit(), []);
  const requests = await Promise.all([send(), send(), send()]);
  assert.deepEqual(requests.map((r) => r.status).sort(), [200, 409, 409]);
  const { id } = await requests.find((r) => r.status === 200)!.json();
  const file = join(f.dir, "prompts", "one", id + ".json");
  const queued = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(queued.workerId, workerId);
  assert.equal(queued.session, "one");
  assert.equal(queued.probe, true);
  assert.equal(queued.text, undefined);
  assert.equal(queued.expiresAt - queued.at, 15000);
  assert.deepEqual(
    audit().map((a) => [a.subject, a.outcome, a.actor.kind]),
    [[id, "attested", "user"]],
  );
  const poll = async () => (await (await call(path + "/reply/" + id)).json()).state;
  assert.equal(await poll(), "taken");
  const message = randomUUID();
  const at = Date.now();
  writeFileSync(
    file,
    JSON.stringify({ id, prompt: id, session: "one", message, finished: false, shape: "id", takenAt: at, submittedAt: at, expiresAt: queued.expiresAt }),
  );
  assert.equal(await poll(), "taken");
  const timestamp = new Date().toISOString();
  f.evidence({ message, text: probeText, timestamp, log: false });
  assert.equal(await poll(), "taken");
  f.evidence({ message, text: probeText, timestamp, file: false });
  assert.equal(await poll(), "started");
  f.history.prepare("INSERT INTO conversations_fts VALUES(?,?,?,?,?,?)").run("one", 0, "", "AC_DESKTOP_OK_01", "[]", "[[2,0]]");
  assert.equal(await poll(), "started");
  assert.equal((await send()).status, 409);
  const rows = audit();
  assert.equal(rows.length, 2);
  const report = JSON.parse(rows[0].reason!);
  assert.equal(report.shape, "id");
  assert.equal(report.candidate, message);
  assert.equal(report.step, 1);
  assert.equal(report.fileMatched, true);
  assert.equal(report.stepMatched, true);
  assert.equal(report.turn, "unknown");
  assert.equal(report.response, "match");
  assert.ok(report.submissionMs <= report.fileMs && report.fileMs <= report.stepMs && report.stepMs <= report.responseMs && report.responseMs < 15000);
  for (const privateValue of [probeText, idleStatement, "AC_DESKTOP_OK_01", f.dir, workerId, agentKey]) assert.ok(!JSON.stringify(rows).includes(privateValue));
  assert.equal(register("two").get("antigravity")!.replies!.ownerStatement, undefined);
  const ordinary = workbenchIntegrations(f.db, { antigravity: channel }).get("antigravity")!;
  assert.equal(ordinary.replies!.ownerStatement, undefined);
  assert.ok("error" in (await ordinary.replies!.send("one", probeText)));
});

for (const failure of ["revocation", "helper restart", "audit", "ambiguous handoff", "empty result"]) {
  test("Desktop probe cannot retry after " + failure, { skip: process.platform !== "win32" }, async (t) => {
    const { f, channel, integrations, audit, signal } = probeFixture(t);
    const { call, path } = await desktopHttp(t, f, integrations);
    const send = () => call(path + "/reply", fixedRequest);
    const leave = channel.leaveProbe.bind(channel);
    if (failure === "audit")
      f.db.exec("CREATE TRIGGER reject_probe BEFORE INSERT ON audit_log WHEN NEW.action='desktop-probe-idle' BEGIN SELECT RAISE(ABORT,'refuse'); END;");
    channel.leaveProbe = (session, id, worker, current) => {
      if (failure === "revocation") {
        f.change(desktop, false);
        f.change(desktop, true);
      }
      if (failure === "helper restart") signal({ workerId: randomUUID() });
      if (failure === "ambiguous handoff") throw Error("PRIVATE");
      leave(session, id, worker, current);
    };
    const result = await send();
    if (failure === "empty result") {
      assert.equal(result.status, 200);
      const { id } = await result.json();
      const at = Date.now();
      writeFileSync(
        join(f.dir, "prompts", "one", id + ".json"),
        JSON.stringify({ id, prompt: id, session: "one", shape: "empty", refused: "PRIVATE", takenAt: at, submittedAt: at, expiresAt: at + 15000 }),
      );
      assert.equal((await (await call(path + "/reply/" + id)).json()).state, "refused");
      assert.equal(JSON.parse(audit()[0].reason!).shape, "empty");
    } else {
      assert.equal(result.status, 409);
      assert.equal(existsSync(join(f.dir, "prompts", "one")) && readdirSync(join(f.dir, "prompts", "one")).length > 0, false);
    }
    assert.equal((await send()).status, 409);
    assert.ok(!JSON.stringify(audit()).includes("PRIVATE"));
    assert.equal(audit().filter((a) => a.outcome === "attested").length, failure === "audit" ? 0 : 1);
  });
}

test("Desktop probe expires without promoting a late transcript or retaining a reusable grant", { skip: process.platform !== "win32" }, async (t) => {
  const { f, integrations, audit } = probeFixture(t);
  const { call, path } = await desktopHttp(t, f, integrations);
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const { id } = await (await call(path + "/reply", fixedRequest)).json();
  const message = randomUUID();
  const at = Date.now();
  writeFileSync(
    join(f.dir, "prompts", "one", id + ".json"),
    JSON.stringify({ session: "one", prompt: id, id, shape: "text", message, finished: false, takenAt: at, submittedAt: at, expiresAt: at + 15000 }),
  );
  const timestamp = new Date().toISOString();
  f.evidence({ message, timestamp, text: probeText, log: false });
  now += 250;
  const poll = async () => (await (await call(path + "/reply/" + id)).json()).state;
  assert.equal(await poll(), "taken");
  now += 14750;
  f.evidence({ message, timestamp, text: probeText, file: false });
  t.mock.timers.tick(500);
  const row = audit()[0];
  assert.equal(row.outcome, "unconfirmed");
  const report = JSON.parse(row.reason!);
  assert.equal(report.fileMatched, true);
  assert.equal(report.fileMs, 250);
  assert.equal(report.stepMatched, false);
  assert.equal(report.response, "unobserved");
  assert.equal(await poll(), "refused");
  assert.equal((await call(path + "/reply", fixedRequest)).status, 409);
});

test("an attestation never overrules known busy or supplies a second attempt", async (t) => {
  const { f, channel, signal } = installedFixture(t);
  signal();
  f.change(desktop, true);
  f.peer.turnActive = () => true;
  const replies = desktopProbe(f.db, channel, f.peer, "one");
  const owner = Object.assign((s: string) => s === "one", { attestation: idleStatement });
  assert.ok("error" in (await replies.send("one", probeText, undefined, owner)));
  f.peer.turnActive = () => "unknown";
  assert.ok("error" in (await replies.send("one", probeText, undefined, owner)));
  assert.equal(existsSync(join(f.dir, "prompts")), false);
});
