import "./empty-homes.ts";
import { plainMuse, museAccountTag, museClient, initMuse } from "../src/agents/muse-acp.ts";
import { acpReleases } from "../src/installed-acp.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { acpOnboarding } from "../src/agents/acp-onboarding.ts";
import { setupRoot, artifactUrl } from "../src/agents/setup-downloads.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { antigravityEnvironment, antigravityPolicy, antigravityReleases, separateAntigravityFolders } from "../src/antigravity-cli.ts";
import { antigravityProfile, antigravitySettings, plainAntigravityProfile } from "../src/antigravity-cli-policy.ts";
import { Billing } from "../src/billing.ts";
import { config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { grokPolicy } from "../src/grok-policy.ts";
import { fileSha256 } from "../src/knowledge/qualified-builds.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools, whoamiTool } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { antigravityIntegration } from "../src/messaging/integrations/antigravity.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { sendMessageTool } from "../src/messaging/messaging-tools.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import { Projects } from "../src/messaging/projects.ts";
import { SessionView } from "../src/messaging/session-view.ts";
import { qualified, type NativeRelease } from "../src/native-policy.ts";
import { prepareRelease, recordRelease } from "../src/native-qualification.ts";
import { catalogAt, catalogPath } from "../src/native-releases.ts";
import type { NativeConversation } from "../src/native-session.ts";
import { Registry } from "../src/registry/registry.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { leadingRefusal } from "../src/team-runs.ts";
import { temporaryDirectory } from "../src/windows-installation.ts";
import { buildAntigravityClient } from "./fixtures/antigravity-client.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
const launch = "/api/v1/workbench/launchers",
  billing = "/api/v1/billing";
const providerRule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };

let built: Awaited<ReturnType<typeof buildAntigravityClient>> | undefined;
before(async () => {
  if (!windows.skip) built = await buildAntigravityClient();
});
after(() => built?.remove());

async function eventually(ready: () => boolean | Promise<boolean>, what = "the stand-in client") {
  const until = Date.now() + 15_000;
  while (!(await ready())) {
    assert.ok(Date.now() < until, "Timed out waiting for " + what);
    await delay(30);
  }
}

const ops = ["create", "message", "cancel", "cleanup", "billing"] as const;

async function setup(t: TestContext, muse = false, guided = false) {
  const { path: root } = await temporaryDirectory("ac-agy-");
  const previousLocal = process.env.LOCALAPPDATA;
  if (muse || guided) {
    process.env.LOCALAPPDATA = root;
    t.after(() => {
      if (previousLocal) process.env.LOCALAPPDATA = previousLocal;
      else delete process.env.LOCALAPPDATA;
    });
  }
  const clientPolicy = muse ? museClient.policy : antigravityPolicy;
  const home = join(muse ? setupRoot("muse") : guided ? setupRoot("antigravity") : root, "home"),
    workspace = join(root, "workspace"),
    dataDir = join(root, "data"),
    installation = join(root, muse ? "muse.exe" : "agy.exe");
  if (muse) initMuse(home, workspace);
  mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(workspace);
  mkdirSync(dataDir);
  writeFileSync(installation, readFileSync(built!.exe));
  writeFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), antigravitySettings);
  const previous = config.dataDir;
  config.dataDir = dataDir;
  const db = openDb(join(dataDir, "ledger.db"));
  const closing: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    for (const close of closing.reverse()) await close();
    config.dataDir = previous;
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const registry = new Registry(db);
  const input = {
    installation,
    home,
    workspace,
    version: "1.2.3",
    build: await fileSha256(installation),
    model: "gemini-fixture-high",
    account: muse ? museAccountTag("fixture") : "owner-label",
    tenant: "personal",
    expires: Date.now() + 600_000,
  };
  const review = async (mode: NativeConversation, failed?: string) => {
    const draft = await prepareRelease(input, mode, clientPolicy);
    const operations = mode === "collaboration" || mode === "team" ? [...ops, "collaboration"] : ops;
    await recordRelease(
      db,
      dataDir,
      {
        ...draft,
        reviewedAt: Date.now(),
        reviewer: "fixture",
        firstExchange: "synthetic",
        results: Object.fromEntries(operations.map((op) => [op, { passed: op !== failed, evidence: "fixture-" + op }])),
      },
      undefined,
      clientPolicy,
    );
    return draft as { id: string; release: NativeRelease };
  };

  /** Everything the engine does, with the release list and the server the product ships. */
  async function engine() {
    const requests = new Requests(),
      events = new Engine(db, []),
      projects = new Projects(db),
      access = new AgentAccess(db),
      integrations = new Integrations({ billing: new Billing(db), ownerOf: () => undefined });
    integrations.register(antigravityIntegration());
    const policy = () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: false });
    const messenger = new Messenger(db, integrations, { projects, access, policy });
    const tools = new AgentTools()
      .register(whoamiTool)
      .register(sendMessageTool({ messenger, integrations, view: new SessionView(integrations, projects, access), policy }));
    const taskCalls: string[] = [];
    for (const name of ["list_tasks", "assign_task", "review_task"])
      tools.register({
        name,
        description: name,
        inputSchema: { type: "object", properties: {} },
        requiredTrust: "corroborated",
        async run() {
          taskCalls.push(name);
          return { ok: true };
        },
      });
    const options = { access, db, registry, integrations, requests, dataDir, changed: () => events.emit("change") };
    const releases = muse ? acpReleases(museClient, options, registry) : antigravityReleases(options, registry);
    const port = await freePort();
    writeFileSync(join(dataDir, "server.json"), JSON.stringify({ pid: process.pid, port }));
    writeFileSync(join(dataDir, "agent-key"), "a".repeat(48));
    const server = startServer({
      db,
      engine: events,
      requests,
      integrations,
      port,
      dataDir,
      webDir: join(root, "empty-web"),
      nativeReleases: [releases],
      launchers: [],
      instance: WORKBENCH_INSTANCE,
      workbenchKey: WORKBENCH_KEY,
      messaging: { agentKey: () => "a".repeat(48), tools, projects, access, grants: new Grants(), bindLimiter: new BindLimiter(), messenger },
    });
    closing.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await releases.active()?.shutdown();
    });
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + port;
    const request = async (path: string, body?: object, status = 200) => {
      const res = await fetch(
        origin + path,
        wb({ headers: { origin, "content-type": "application/json" }, ...(body && { method: "POST", body: JSON.stringify(body) }) }),
      );
      const value = await res.json();
      assert.equal(res.status, status, path + " " + (value.error ?? ""));
      return value;
    };
    const list = async () => (await request(launch)).releaseLists[0];
    const active = async () => (await request(launch)).launchers[0];
    async function payProvider(provider: string) {
      await request(billing, { provider, rule: providerRule, acceptProviderBilling: true, revision: (await request(billing)).revision });
    }
    const select = async (id: string | null, status = 200) => request(launch + "/release", { id, revision: (await list()).revision }, status);
    async function trust(collaboration = false) {
      const { id, profile } = await active();
      await request(launch + "/profile", {
        id,
        decision: { revision: profile.revision, accept: true, options: { collaboration, gracefulRecovery: false, crashRecovery: false } },
      });
    }
    const start = async (status = 200) => {
      const { id, profile } = await active();
      return request(launch, { id, action: "open", workspace, confirmHostedStart: true, revision: profile.revision }, status);
    };
    async function open(id: string, collaboration = false) {
      await select(id);
      await payProvider(clientPolicy.provider);
      await trust(collaboration);
      const { key } = await start();
      const path = "/api/sessions/" + encodeURIComponent(key);
      const items = async () => (await request(path + "/conversation")) as { role: string; text?: string; tool?: { name: string } }[];
      return {
        key: key as string,
        id: (key as string).split(":")[1],
        path,
        items,
        send: (text: string, status = 200) => request(path + "/reply", { text }, status),
        state: async () => (await request(path)).state as string,
        last: async () => (await items()).at(-1)?.text,
        card: async () => {
          await eventually(async () => (await request("/api/requests")).length === 1, "a card");
          return (await request("/api/requests"))[0];
        },
        decide: (card: { id: string }, kind: string, status = 200) => request("/api/requests/" + card.id + "/decision", { kind }, status),
      };
    }
    return { request, list, active, select, trust, start, open, payProvider, integrations, messenger, projects, access, releases, taskCalls };
  }
  const log = () => (existsSync(join(home, "events.txt")) ? readFileSync(join(home, "events.txt"), "utf8").trim().split("\n") : []);
  return { root, home, workspace, dataDir, installation, input, db, registry, review, engine, log };
}

test("an enrolled ACP owner reply keeps its leader condition until the queued prompt actually starts", windows, async (t) => {
  const f = await setup(t);
  const { id } = await f.review("owner");
  const e = await f.engine();
  const session = await e.open(id);
  const route = e.integrations.get("antigravity-acp")!.replies!;
  await session.send("hold");
  await eventually(async () => (await session.last()) === "holding");
  let leader = session.key;
  const target = { project: f.workspace, run: "active" };
  const runs = { messagesTo: () => ({ run: target.run, session: leader }) };
  const check = () => leadingRefusal(runs, target, session.key)?.error;
  const queued = await route.send(session.id, "for the original leader", undefined, undefined, check);
  assert.ok("id" in queued, JSON.stringify(queued));
  assert.equal(route.status(session.id, queued.id)?.state, "waiting");
  leader = "other:leader";
  writeFileSync(join(f.home, "go"), "");
  await eventually(async () => (await session.state()) === "idle");
  assert.equal(route.status(session.id, queued.id)?.state, "refused");
  assert.equal(f.log().filter((event) => event === "session/prompt").length, 1);
  assert.equal(await session.last(), "holdingreleased");
});

test("an owner conversation needs a review, billing, trust and a start, then runs several turns in one process", windows, async (t) => {
  // A key in the engine's own environment must not reach the client. The stand-in exits if it does.
  process.env.GEMINI_API_KEY = "synthetic";
  t.after(() => void delete process.env.GEMINI_API_KEY);
  const f = await setup(t);
  const { id } = await f.review("owner");
  const e = await f.engine();
  assert.equal((await e.request(launch)).releases, undefined);
  const shown = await e.list();
  assert.equal(shown.provider, "Antigravity CLI");
  assert.equal(shown.catalog, "antigravity-releases.json");
  assert.ok(shown.choices[0].setup);
  assert.equal(new Set(shown.choices.map((c: { setup: string }) => c.setup)).size, 1);
  assert.ok(!shown.canListModels);
  assert.deepEqual(
    shown.choices.map((c: { mode: string; qualified: boolean }) => [c.mode, c.qualified]),
    [
      ["owner", true],
      ["coding", false],
      ["collaboration", false],
      ["team", false],
    ],
  );
  const rows = async () =>
    (await e.request(billing)).providers
      .filter((p: { id: string }) => p.id.startsWith("antigravity"))
      .map((p: { id: string; name: string; providerManaged: boolean }) => [p.id, p.name, p.providerManaged]);
  const desktop = ["antigravity", "Antigravity Desktop", false];
  assert.deepEqual(await rows(), [desktop]);
  await e.select(id);
  const providers = await rows();
  assert.deepEqual(providers[0], desktop);
  assert.equal(providers.length, 2);
  assert.equal(providers[1][0], "antigravity-cli");
  assert.match(providers[1][1], /^Antigravity CLI/);
  assert.equal(providers[1][2], true);
  await e.request(billing, { provider: "antigravity", rule: providerRule, acceptProviderBilling: true, revision: (await e.request(billing)).revision }, 409);
  assert.match((await e.active()).profile.disclosure, /cannot see which account/);
  await e.start(409);
  await e.payProvider("antigravity-cli");
  await e.start(409);
  assert.deepEqual(f.log(), [], "nothing starts before every approval");
  await e.select(null);

  const s = await e.open(id);
  assert.deepEqual(f.log(), ["initialize", "session/new", "session/set_config_option:mode=default", "session/set_config_option:model=gemini-fixture-high"]);
  await s.send("hello");
  await eventually(async () => (await s.last()) === "you said hello");
  await s.send("pause");
  await eventually(async () => (await s.last()) === "working");
  // The next message waits in Connector. The stand-in would record a steered turn.
  const { id: waiting } = await s.send("next");
  assert.equal((await e.request(s.path + "/reply/" + waiting)).state, "waiting");
  const stop = await e.request(s.path.replace("/api/", "/api/v1/") + "/stop", {});
  assert.ok(stop.id);
  await eventually(async () => (await s.state()) === "idle");
  assert.equal((await e.request(s.path + "/reply/" + waiting)).state, "refused");
  await s.send("again");
  await eventually(async () => (await s.last()) === "you said again");
  await e.request(launch, { id: "antigravity-acp-owner", action: "close" });
  assert.deepEqual(
    new AuditLog(f.db)
      .recent()
      .filter((r) => r.action === "acp-session-end" && r.subject === s.id)
      .map((r) => r.outcome),
    ["launcher-stop"],
  );
  assert.equal(e.integrations.get("antigravity-acp"), undefined);
  assert.deepEqual(f.log().slice(4), ["session/prompt", "session/prompt", "session/cancel", "session/prompt"]);
  assert.equal((await e.active()).profile.consented, false, "trust ends with the session");
});

test("coding shows each edit and command on a card and does nothing that was declined", windows, async (t) => {
  const f = await setup(t);
  const file = join(f.workspace, "sum.js"),
    before = "export const sum = (a, b) => a-b;\n";
  writeFileSync(file, before);
  const { id } = await f.review("coding");
  const e = await f.engine();
  const s = await e.open(id);
  for (const [text, name, declined, done] of [
    ["edit", "Edit", "edit declined", "edited"],
    ["run", "Command", "command declined", "command finished"],
  ]) {
    await s.send(text);
    let card = await s.card();
    assert.equal(card.toolName, name);
    assert.match(card.detail, text === "edit" ? /\+ export const sum = \(a, b\) => a\+b;/ : /command: echo ran> ran\.txt/);
    await s.decide(card, "deny");
    await eventually(async () => (await s.last()) === declined);
    assert.equal(readFileSync(file, "utf8"), text === "edit" ? before : before.replace("a-b", "a+b"));
    assert.equal(existsSync(join(f.workspace, "ran.txt")), false);
    await s.send(text);
    card = await s.card();
    await s.decide(card, "always", 409);
    await s.decide(card, "allow");
    await eventually(async () => (await s.last()) === done);
  }
  assert.equal(readFileSync(file, "utf8"), before.replace("a-b", "a+b"));
  assert.equal(existsSync(join(f.workspace, "ran.txt")), true);
  // Withdrawing the billing choice while a card waits also ends the session.
  await s.send("run");
  const card = await s.card();
  await e.request(billing, { provider: "antigravity-cli", rule: null, revision: (await e.request(billing)).revision });
  await s.decide(card, "allow", 409);
  await eventually(async () => (await e.request("/api/requests")).length === 0);
  await eventually(async () => (await s.state()) === "closed");
  assert.equal((await e.active()).profile.consented, false);
});

for (const [mode, muse] of [
  ["collaboration", false],
  ["team", false],
  ["collaboration", true],
  ["team", true],
] as const)
  test(`${muse ? "Muse" : "Antigravity"} ${mode} works in both directions, and a second message waits for the first turn`, windows, async (t) => {
    const f = await setup(t, muse);
    const agent = muse ? "muse-acp" : "antigravity-acp";
    const { id } = await f.review(mode);
    const e = await f.engine();
    assert.ok(e.projects.register(f.workspace).ok);
    const peer = { agent: "fixture", sessionId: "sender", workspace: f.workspace, title: "Fixture" };
    const received: string[] = [];
    e.integrations.register({
      id: peer.agent,
      tools: ["send_message"],
      billing: { providerManaged: true },
      sessions: { eligibility: () => ({ ok: true, session: peer }), list: () => [peer] },
      delivery: {
        availability: () => ({ ok: true, needsWake: false }),
        async dispatch(_, message) {
          received.push(message.text);
          return { state: "queued", receipt: message.id };
        },
        observe: () => "observed",
      },
    });
    const s = await e.open(id, true);
    if (muse) {
      assert.ok(f.log().includes("listed send_message"));
      assert.equal(f.log().includes("listed assign_task"), mode === "team");
      assert.equal(f.log().includes("listed review_task"), mode === "team");
    }
    const enrolled = e.integrations.get(agent)!;
    assert.equal(enrolled.tools?.includes("team_overview"), mode === "team");
    assert.equal(enrolled.tools?.includes("team_workers"), mode === "team");
    assert.equal(enrolled.tools?.includes("review_task"), mode === "team");
    assert.equal(typeof enrolled.teamOverview === "function" && enrolled.teamOverview(s.id), mode === "team");
    assert.equal(typeof enrolled.teamOverview === "function" && enrolled.teamOverview("wrong"), false);
    await e.payProvider(peer.agent);
    const ask = (text: string) =>
      e.messenger.send({
        from: { ...peer, kind: "agent-session", trust: "corroborated", evidence: [] },
        to: { agent: agent, sessionId: s.id },
        text,
        requireReply: true,
        presenter: "fixture:sender",
        idempotencyKey: text,
      });
    const first = await ask("first question");
    assert.equal(first.state, "queued", first.reason);
    const card = await s.card();
    assert.equal(card.toolName, "Agent Connector");
    assert.match(card.detail, /fixture answer/);
    const second = await ask("second question");
    assert.equal(second.state, "queued", second.reason);
    const state = (message: { id: string | null }) => {
      e.messenger.follow();
      return e.messenger.journal.get(message.id!)?.state;
    };
    assert.equal(state(second), "queued");
    await s.decide(card, "allow");
    await eventually(() => received.length === 1, "the first answer");
    assert.match(received[0], /fixture answer/);
    const next = await s.card();
    assert.notEqual(next.id, card.id);
    await s.decide(next, "allow");
    await eventually(() => received.length === 2, "the second answer");
    await eventually(async () => (await s.state()) === "idle");
    assert.equal(state(first), "observed");
    assert.equal(state(second), "observed");
    assert.deepEqual(
      f.log().filter((line) => /session\/prompt|during|STEERED/.test(line)),
      ["session/prompt", "session/prompt"],
    );
    const prompts = () => f.log().filter((line) => line === "session/prompt").length;

    // Only the exact call the owner allowed goes out, and only once.
    writeFileSync(join(f.home, "misuse.txt"), "");
    const third = await ask("third question");
    assert.equal(third.state, "queued", third.reason);
    await s.decide(await s.card(), "allow");
    await eventually(async () => (await s.last()) === "answered");
    assert.deepEqual(
      f.log().filter((line) => line.startsWith("refused")),
      ["send_message", "whoami", "send_message"].map(
        (name) => "refused " + name + (muse ? ": No current owner approval for this call." : ": The owner did not allow this exact call."),
      ),
    );
    assert.equal(received.length, 3);
    assert.equal(JSON.stringify(received).includes("never shown"), false);
    rmSync(join(f.home, "misuse.txt"));

    // Stop drops a peer's waiting message. Its sender still has access.
    await eventually(async () => (await s.state()) === "idle");
    await s.send("pause");
    await eventually(() => prompts() === 4, "running prompt before Stop");
    const stopped = await ask("fourth question");
    assert.equal(stopped.state, "queued", stopped.reason);
    await e.request(s.path.replace("/api/", "/api/v1/") + "/stop", {});
    await eventually(() => state(stopped) === "failed");
    await eventually(async () => (await s.state()) === "idle");
    assert.equal(prompts(), 4);

    // A sender whose access was revoked while its message waited starts no turn when the running one ends by itself.
    await s.send("hold");
    await eventually(async () => (await s.last()) === "holding");
    const late = await ask("fifth question");
    assert.equal(late.state, "queued", late.reason);
    e.access.revoke({ kind: "session", agent: peer.agent, sessionId: peer.sessionId }, "test");
    writeFileSync(join(f.home, "go"), "");
    await eventually(async () => (await s.state()) === "idle");
    assert.equal(await s.last(), "holdingreleased");
    await eventually(() => state(late) === "failed");
    await s.send("hello");
    await eventually(async () => (await s.last()) === "you said hello");
    assert.equal(prompts(), 6);
    assert.equal(f.log().includes("session/cancel"), true);

    if (muse && mode === "team") {
      await s.send("list-tasks");
      const listing = await s.card();
      assert.equal(listing.summary, "mcp__agent_connector__list_tasks");
      assert.deepEqual(JSON.parse(listing.detail), {});
      await s.decide(listing, "deny");
      await eventually(async () => (await s.last()) === "not listed");
      await s.send("list-tasks");
      const revoked = await s.card();
      e.access.revoke({ kind: "session", agent, sessionId: s.id }, "test");
      await eventually(async () => !(await e.request("/api/requests")).some((c: { id: string }) => c.id === revoked.id));
      assert.deepEqual(e.taskCalls, []);
    }

    // Close ends the session, its trust and its place among the message destinations.
    await e.request(launch, { id: agent + "-" + mode, action: "close" });
    assert.equal(e.integrations.get(agent), undefined);
    assert.equal((await e.active()).profile.consented, false);
    await s.send("hello", 400);
  });

test("withdrawing the active profile records loss of authority, not a routine close", windows, async (t) => {
  const f = await setup(t);
  const { id } = await f.review("owner");
  const e = await f.engine();
  const s = await e.open(id);
  const current = await e.active();
  await e.request(launch + "/profile", { id: current.id, decision: { revision: current.profile.revision, accept: false } });
  const ends = new AuditLog(f.db).recent().filter((r) => r.action === "acp-session-end" && r.subject === s.id);
  assert.deepEqual(
    ends.map((r) => r.outcome),
    ["authority-lost"],
  );
});

test("a signed-out client starts no turn and says why", windows, async (t) => {
  const f = await setup(t);
  const { id } = await f.review("owner");
  writeFileSync(join(f.home, "signed-out"), "");
  const e = await f.engine();
  await e.select(id);
  await e.payProvider("antigravity-cli");
  await e.trust();
  await e.start(409);
  assert.deepEqual(f.log(), ["initialize", "session/new"]);
  assert.deepEqual(
    new AuditLog(f.db)
      .recent()
      .filter((r) => r.action === "acp-session-end")
      .map((r) => [r.outcome, r.reason]),
    [["authentication-required", '{"phase":"startup"}']],
  );
  assert.equal(e.integrations.get("antigravity-acp"), undefined);
});

for (const [name, text] of [
  ["replaces its own program", "replace-client"],
  ["stops unexpectedly", "crash"],
])
  test("a client that " + name + " loses its session", windows, async (t) => {
    const f = await setup(t);
    const { id } = await f.review("owner");
    const e = await f.engine();
    const s = await e.open(id);
    await s.send(text);
    await eventually(async () => (await e.active()).session === null || (await e.active()).profile.consented === false);
    await s.send("hello", 409);
    const ends = new AuditLog(f.db).recent().filter((r) => r.action === "acp-session-end" && r.subject === s.id);
    assert.equal(ends.length, 1);
    // The OS can deliver the pipe event before the helper's exit.
    if (text === "crash") assert.match(ends[0].outcome, /^(process-exit-nonzero|transport-(end|error|close))$/);
    else assert.equal(ends[0].outcome, "authority-lost");
  });

for (const [name, change] of [
  ["another build", (f) => appendFileSync(f.installation, "x")],
  ["a permission rule", (f) => writeFileSync(settingsFile(f), JSON.stringify({ toolPermission: "strict", permissions: { allow: ["command(*)"] } }))],
  ["settings that do not ask", (f) => writeFileSync(settingsFile(f), JSON.stringify({ toolPermission: "request-review" }))],
  ["another model provider", (f) => writeFileSync(settingsFile(f), JSON.stringify({ toolPermission: "strict", modelProvider: "gemini" }))],
  ["a workspace hook", (f) => writeIn(join(f.workspace, ".agents"), "hooks.json", { audit: { PreToolUse: [] } })],
  ["a workspace MCP server", (f) => writeIn(join(f.workspace, ".agents"), "mcp_config.json", { mcpServers: { other: { command: "x" } } })],
  ["a profile plugin", (f) => mkdirSync(join(f.home, ".gemini", "config", "plugins", "other"), { recursive: true })],
] as [string, (f: Awaited<ReturnType<typeof setup>>) => void][])
  test("a review stops applying after " + name, windows, async (t) => {
    const f = await setup(t);
    const { id } = await f.review("owner");
    const e = await f.engine();
    await e.select(id);
    assert.equal((await e.active()).native.current, true);
    change(f);
    assert.equal((await e.active()).native.current, false);
    await e.select(null);
    await e.select(id, 409);
    await assert.rejects(prepareRelease(f.input, "owner", antigravityPolicy));
    assert.deepEqual(f.log(), []);
  });
const settingsFile = (f: { home: string }) => join(f.home, ".gemini", "antigravity-cli", "settings.json");
function writeIn(folder: string, name: string, content: object) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), JSON.stringify(content));
}

test("one session type's review never opens another, and a failed operation opens nothing", windows, async (t) => {
  const f = await setup(t);
  const { release } = await f.review("owner");
  const ready = (mode: NativeConversation) => qualified(antigravityPolicy, f.registry, release, mode);
  assert.deepEqual([ready("owner"), ready("coding"), ready("collaboration"), ready("team")], [true, false, false, false]);
  await f.review("coding", "cancel");
  assert.equal(ready("coding"), false);
  // Another model, account or workspace is another subject.
  assert.equal(qualified(antigravityPolicy, f.registry, { ...release, model: "gemini-default" }, "owner"), false);
  assert.equal(qualified(antigravityPolicy, f.registry, { ...release, account: "other" }, "owner"), false);
  // Neither provider's report is accepted by the other.
  const draft = await prepareRelease(f.input, "owner", antigravityPolicy);
  const report = {
    ...draft,
    reviewedAt: Date.now(),
    reviewer: "fixture",
    firstExchange: "x",
    results: Object.fromEntries(ops.map((op) => [op, { passed: true, evidence: "x" }])),
  };
  await assert.rejects(recordRelease(f.db, f.dataDir, report, undefined, grokPolicy));
  await assert.rejects(prepareRelease(f.input, undefined, antigravityPolicy), /Choose a session type/);
});

test("the client gets a fixed environment, and the owner's tools only for coding", windows, () => {
  const names = Object.keys(antigravityEnvironment("C:\\h", "C:\\t")).sort();
  assert.deepEqual(names, [
    "APPDATA",
    "ComSpec",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "PATH",
    "PATHEXT",
    "SystemDrive",
    "SystemRoot",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "WINDIR",
  ]);
  const node = process.execPath.slice(0, process.execPath.lastIndexOf("\\"));
  const path = (mode: NativeConversation) => antigravityEnvironment("C:\\h", "C:\\t", mode).PATH!.toLowerCase();
  assert(!path("owner").includes(node.toLowerCase()) && !path("collaboration").includes(node.toLowerCase()));
  assert.equal(path("coding").startsWith(path("owner")), true);
});

test("the private profile and workspace stay apart from the owner's own Antigravity folders", windows, async (t) => {
  assert(separateAntigravityFolders("C:\\data\\home", "C:\\work", "C:\\Users\\me"));
  assert(separateAntigravityFolders("C:\\Users\\me\\AppData\\Local\\x\\home", "C:\\Users\\me\\code", "C:\\Users\\me"));
  for (const [home, workspace] of [
    ["C:\\Users\\me", "C:\\work"],
    ["C:\\data\\home", "C:\\data\\home\\work"],
    ["C:\\data\\home", "C:\\Users\\me\\.gemini\\antigravity"],
    ["C:\\Users\\me\\.gemini", "C:\\work"],
    ["C:\\data\\home", "C:\\Users\\me"],
  ])
    assert(!separateAntigravityFolders(home, workspace, "C:\\Users\\me"), home + " " + workspace);
  const f = await setup(t);
  // The client rewrites its settings with display choices and drops its own defaults.
  writeFileSync(settingsFile(f), "\uFEFF" + JSON.stringify({ toolPermission: "strict", colorScheme: "tokyo night" }));
  writeIn(join(f.home, ".gemini", "config"), "mcp_config.json", { mcpServers: {} });
  assert(plainAntigravityProfile(f.home, f.workspace));
  writeFileSync(settingsFile(f), JSON.stringify({ toolPermission: "strict", agentMode: "auto" }));
  assert(!plainAntigravityProfile(f.home, f.workspace));
});

test("the disclosure says what each session type can do and what Connector cannot see", () => {
  const release = { ...sample, file: "a".repeat(64), signIn: "b".repeat(64), directories: "c".repeat(64) };
  const text = (mode: NativeConversation) => antigravityProfile(release, mode).descriptor.disclosure;
  assert.match(text("coding"), /A command you approve runs as you/);
  assert.match(text("owner"), /Only desktop owner text/);
  for (const mode of ["owner", "coding", "collaboration"] as const) assert.match(text(mode), /cannot see which account that is[\s\S]*Provider Managed/);
});
const sample = {
  installation: "C:\\a\\agy.exe",
  home: "C:\\b",
  workspace: "C:\\c",
  version: "1.2.3",
  build: "d".repeat(64),
  model: "gemini-fixture-high",
  account: "owner",
  tenant: "personal",
  expires: Date.now() + 1000,
};

test("Settings downloads remain on the respective publisher's distribution paths", () => {
  for (const url of [
    "https://example.org/file.exe",
    "http://lookaside.facebook.com/lookaside/muse/download/",
    "https://lookaside.facebook.com@other.invalid/lookaside/muse/download/",
    "https://lookaside.facebook.com/other",
    "https://storage.googleapis.com/unknown/windows-x64/cli_windows_x64.exe",
  ]) {
    for (const agent of ["muse", "antigravity"] as const) assert.throws(() => artifactUrl(agent, url));
  }
  assert.equal(artifactUrl("muse", "https://lookaside.facebook.com/lookaside/muse/download/?file=abc").search, "?file=abc");
  assert.equal(
    artifactUrl("antigravity", "https://storage.googleapis.com/antigravity-public/antigravity-cli/test/windows-x64/cli_windows_x64.exe").protocol,
    "https:",
  );
});

for (const agent of ["muse", "antigravity"] as const)
  test(agent + " Settings requires fresh, matching permission evidence and separate activation", windows, async (t) => {
    const f = await setup(t, agent === "muse", true);
    const e = await f.engine();
    const target = { account: f.input.account, tenant: f.input.tenant, model: f.input.model, mode: "team" as const };
    const controller = new AbortController(),
      signal = controller.signal;
    const onboarding = acpOnboarding(agent, { executable: f.installation, sha256: f.input.build, fileVersion: null }, f.workspace);
    if (agent === "muse") {
      // The setup adapter builds a clean environment, so only this fixture can opt
      // into a hidden interactive console. Never show a sign-in window during tests.
      const environment = museClient.environment;
      const previous = process.env.AC_TEST_LOGIN_CONSOLE;
      try {
        process.env.AC_TEST_LOGIN_CONSOLE = "hidden";
        assert.equal(environment(f.home, f.workspace).AC_TEST_LOGIN_CONSOLE, undefined, "real sign-in ignores inherited test flags");
      } finally {
        if (previous === undefined) delete process.env.AC_TEST_LOGIN_CONSOLE;
        else process.env.AC_TEST_LOGIN_CONSOLE = previous;
      }
      t.mock.method(museClient, "environment", (home: string, scratch: string) => ({
        ...environment(home, scratch),
        AC_TEST_LOGIN_CONSOLE: "hidden",
      }));
      writeFileSync(join(f.home, "cancel-login"), "");
      await assert.rejects(onboarding.login(signal));
      assert.equal(readFileSync(join(f.home, "hidden-login"), "utf8"), "cancel");
      rmSync(join(f.home, "cancel-login"));
      await onboarding.login(signal);
      assert.equal(readFileSync(join(f.home, "hidden-login"), "utf8"), "cancelsuccess");
      rmSync(join(f.home, "hidden-login"));
      assert.equal(onboarding.account, undefined);
    }
    const list = e.releases;
    const revision = list.revision();
    assert.ok(list.setup);
    await assert.rejects(list.setup("unknown", async () => assert.fail()));
    assert.ok((await list.setup(revision, () => onboarding.list(signal))).includes(target.model));
    const save = () => list.setup!(revision, () => onboarding.review(f.db, f.dataDir, target, signal));
    await assert.rejects(save());
    await assert.rejects(onboarding.test(signal, target, "tools"));
    await onboarding.test(signal, target, "reply");
    await assert.rejects(onboarding.test(signal, { ...target, account: "other" }, "tools"));
    if (agent === "antigravity") writeFileSync(join(f.home, "split"), "");
    const next = await onboarding.test(signal, target, "tools");
    if (agent === "antigravity") {
      assert.equal(next, "command");
      await assert.rejects(save());
      await onboarding.test(signal, target, "command");
    } else assert.equal(next, undefined);
    await assert.rejects(onboarding.review(f.db, f.dataDir, { ...target, mode: "owner" }, signal));
    await save();
    assert.notEqual(list.revision(), revision);
    await assert.rejects(save());
    assert.equal(list.active(), undefined);
    assert.equal(list.view().startup?.enabled, false);
    assert.deepEqual(
      list
        .view()
        .choices.filter((c) => c.qualified)
        .map((c) => c.mode),
      ["team"],
    );
    assert.ok(!existsSync(join(f.workspace, "ac-check.txt")));
    await e.select(list.view().choices.find((c) => c.mode === "team")!.id);
    await assert.rejects(list.setup(list.revision(), async () => assert.fail()));
    controller.abort();
    await assert.rejects(onboarding.list(signal));
  });

for (const agent of ["muse", "antigravity"] as const)
  test(agent + " Settings review lasts just under 30 days, which no later review extends", windows, async (t) => {
    const f = await setup(t, agent === "muse", true);
    const policy = agent === "muse" ? museClient.policy : antigravityPolicy;
    const day = 86_400_000;
    const flow = acpOnboarding(agent, { executable: f.installation, sha256: f.input.build, fileVersion: null }, f.workspace);
    const signal = new AbortController().signal;
    await flow.list(signal);
    const review = async (mode: "team" | "collaboration") => {
      const target = { account: f.input.account, tenant: f.input.tenant, model: f.input.model, mode };
      await flow.test(signal, target, "reply");
      await flow.test(signal, target, "tools");
      await flow.review(f.db, f.dataDir, target, signal);
      const releases = catalogAt(catalogPath(f.dataDir, policy), policy);
      assert.equal(releases.length, 1);
      return releases[0];
    };
    const release = await review("team");
    const left = release.expires - Date.now();
    assert.ok(left > 30 * day - 2 * 3_600_000 && left < 30 * day, String(left));
    assert.equal((await review("collaboration")).expires, release.expires);
    assert.equal((await review("team")).expires, release.expires);
    await assert.rejects(prepareRelease({ ...f.input, expires: Date.now() + 30 * day + 10_000 }, "team", policy), "longer than a review may last");
    const registry = new Registry(f.db, { now: () => Date.now() });
    t.mock.timers.enable({ apis: ["Date"], now: release.expires - 1 });
    assert.equal(qualified(policy, registry, release, "team"), true);
    assert.equal(qualified(policy, registry, release, "owner"), false, "a session type nobody reviewed");
    t.mock.timers.setTime(release.expires);
    assert.equal(qualified(policy, registry, release, "team"), false);
    t.mock.timers.reset();
  });

test("Muse Personal requires a separate clean probe and refuses coding and unexpected activity", windows, async (t) => {
  const f = await setup(t, true, true);
  const setupFlow = acpOnboarding("muse", { executable: f.installation, sha256: f.input.build, fileVersion: null }, f.workspace);
  const target = { account: f.input.account, tenant: f.input.tenant, model: f.input.model, mode: "owner" as const };
  const signal = new AbortController().signal;
  await setupFlow.list(signal);
  const save = () => setupFlow.review(f.db, f.dataDir, target, signal);
  await assert.rejects(setupFlow.test(signal, { ...target, mode: "coding" }, "reply"));
  await assert.rejects(f.review("coding"));
  for (const flag of ["unexpected-call", "unexpected-write"]) {
    writeFileSync(join(f.home, flag), "");
    await setupFlow.test(signal, target, "reply");
    await assert.rejects(save());
    await assert.rejects(setupFlow.test(signal, target, "tools"));
    await assert.rejects(save());
    rmSync(join(f.home, flag));
  }
  const probe = readFileSync(join(f.home, "probe.txt"), "utf8");
  assert.notEqual(probe, f.workspace);
  assert.match(probe, /[\\/]ac-muse-check-[\w-]+$/);
  assert.equal(readFileSync(join(probe, "ac-command.txt"), "utf8"), "ok");
  unlinkSync(join(probe, "ac-command.txt"));
  rmdirSync(probe);
  assert.equal(existsSync(join(f.workspace, "ac-command.txt")), false);
  await setupFlow.test(signal, target, "reply");
  await setupFlow.test(signal, target, "tools");
  await save();
});

for (const interruption of ["cancel", "zero", "empty", "eof"])
  test("Muse relay " + interruption + " retires an owner card before the ACP turn ends", windows, async (t) => {
    const f = await setup(t, true);
    const { id } = await f.review("team");
    const e = await f.engine();
    const session = await e.open(id, true);
    const marker = join(f.home, "events.txt");
    writeFileSync(marker + ".interrupt", interruption);
    await session.send("list-tasks");
    const card = await session.card();
    assert.equal(card.summary, "mcp__agent_connector__list_tasks");
    writeFileSync(marker + ".cancel", "");
    await eventually(async () => !(await e.request("/api/requests")).length, "the stale card to disappear");
    assert.equal(await session.state(), "running");
    await session.decide(card, "allow", 409);
    writeFileSync(marker + ".finish", "");
    await eventually(async () => (await session.last()) === "not listed");
    assert.deepEqual(e.taskCalls, []);
  });

test("Muse Team can never approve an edit or command even if the host requests one", windows, async (t) => {
  const f = await setup(t, true);
  const { id } = await f.review("team");
  const e = await f.engine();
  const file = join(f.workspace, "sum.js");
  writeFileSync(file, "a-b");
  const s = await e.open(id, true);
  for (const [request, answer] of [
    ["edit", "edit declined"],
    ["run", "command declined"],
  ]) {
    await s.send(request);
    await eventually(async () => (await s.last()) === answer);
    assert.equal((await e.request("/api/requests")).length, 0);
  }
  assert.equal(readFileSync(file, "utf8"), "a-b");
  assert.equal(existsSync(join(f.workspace, "ran.txt")), false);
});

for (const flag of ["key", "switched"])
  test("Muse refuses a prompt after an account change: " + flag, windows, async (t) => {
    const f = await setup(t, true);
    const { id } = await f.review("team");
    const e = await f.engine();
    const s = await e.open(id, true);
    writeFileSync(join(f.home, flag), "");
    await s.send("must never reach provider");
    await eventually(async () => (await e.active()).session === null || (await e.active()).profile.consented === false, "the changed account to disconnect");
    await s.send("still blocked", 409);
    assert.ok(!f.log().includes("session/prompt"));
  });

test("Muse accepts only the default bundled extension folders", windows, async (t) => {
  const f = await setup(t, true);
  mkdirSync(join(f.home, "muse", "plugins", "cache", "builtin"), { recursive: true });
  mkdirSync(join(f.home, "muse", "skills", "bundled", "built-in~unavailable"), { recursive: true });
  assert.ok(plainMuse(f.home, f.workspace));
  for (const path of [join(f.home, "muse", "mcp_servers.json"), join(f.home, "AGENTS.md")]) {
    writeFileSync(path, "{}");
    assert.equal(plainMuse(f.home, f.workspace), false);
    rmSync(path);
  }
  mkdirSync(join(f.home, "muse", "skills", "another-skill"));
  assert.equal(plainMuse(f.home, f.workspace), false);
});
