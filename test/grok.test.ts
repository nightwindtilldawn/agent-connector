// Grok CLI: sessions, tokens, titles, the conversation and live state, read
// from a session folder laid out as Grok CLI 1.0.92 writes it. Temporary
// folders only; the real ~/.grok is never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-grok-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.GROK_HOME = join(root, "grok");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none"); // never the real Grok Bot cache
process.env.ANTIGRAVITY_HOME = join(root, "antigravity-none"); // never the real Antigravity conversations
process.env.GROK_HOME ??= join(root, "grok");
process.env.DSH_HOME ??= join(root, "dsh");

const { grok, grokOpenSessions, grokTurnOpen } = await import("../src/agents/grok.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { listSessions, conversation, joinChunks } = await import("../src/queries.ts");

const ID = "01a224db-8fcb-7770-b98c-6f7ed1c1dc5c";
const CWD = "C:\\Users\\Jerry\\Documents\\Projects\\agent-connector";
const folder = join(root, "grok", "sessions", encodeURIComponent(CWD), ID);
const updates = join(folder, "updates.jsonl");
mkdirSync(folder, { recursive: true });

const T0 = 1795914728104;
const update = (sessionUpdate: string, extra: object, meta: object = {}, method = "session/update") =>
  JSON.stringify({ method, params: { sessionId: ID, update: { sessionUpdate, ...extra }, _meta: { agentTimestampMs: T0, ...meta } } });
const userMsg = (text: string, turn: string) =>
  update("user_message_chunk", { content: { type: "text", text }, _meta: { modelId: "grok-4.7" } }, { promptId: turn });
const agentMsg = (text: string, turn: string) => update("agent_message_chunk", { content: { type: "text", text } }, { promptId: turn });
const done = (turn: string, eventId: string, usage: object) =>
  update("turn_completed", { prompt_id: turn, stop_reason: "end_turn", usage }, { eventId, agentTimestampMs: T0 + 8000 }, "_x.ai/session/update");
const USAGE = {
  inputTokens: 64640,
  outputTokens: 500,
  cachedReadTokens: 42496,
  cacheCreationTokens: 0,
  reasoningTokens: 98,
  modelUsage: { "grok-4.7-build": { inputTokens: 64640, outputTokens: 500, cachedReadTokens: 42496, cacheCreationTokens: 0, reasoningTokens: 98 } },
};

writeFileSync(join(folder, "summary.json"), JSON.stringify({ info: { id: ID, cwd: CWD }, session_summary: "What's in this folder contents" }));
writeFileSync(
  updates,
  [
    userMsg("what's in this folder?", "p1"),
    update("agent_thought_chunk", { content: { type: "text", text: "thinking…" } }, { promptId: "p1" }),
    agentMsg("I'll look at ", "p1"),
    agentMsg("the folder.", "p1"),
    update(
      "tool_call",
      { toolCallId: "call-1", title: "list_dir", rawInput: { target_directory: CWD }, _meta: { "x.ai/tool": { name: "list_dir" } } },
      { promptId: "p1" },
    ),
    agentMsg("It holds the project.", "p1"),
    done("p1", "e-345", USAGE),
  ].join("\n") + "\n",
);

test("a Grok CLI session reads with its title, folder, model and turn tokens", () => {
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [grok]);
  engine.discover();
  engine.poll();
  const [s] = listSessions(db, integrations, new Map(), new Set());
  assert.equal(s.key, `grok:${ID}`);
  assert.equal(s.title, "What's in this folder contents"); // generated beats the first prompt
  assert.equal(s.cwd, CWD);
  assert.equal(s.model, "grok-4.7-build");
  // Input includes the cached part in Grok's numbers; the ledger keeps them apart.
  assert.deepEqual({ ...s.tokens }, { input: 22144, output: 500, reasoning: 98, cacheRead: 42496, cacheWrite: 0, calls: 1, total: 65140 });

  // Reading again counts nothing twice; a second turn adds its own.
  appendFileSync(updates, userMsg("and the tests?", "p2") + "\n" + done("p2", "e-400", { inputTokens: 1000, outputTokens: 10, cachedReadTokens: 0 }) + "\n");
  engine.poll();
  engine.poll();
  const [again] = listSessions(db, integrations, new Map(), new Set());
  assert.equal(again.tokens.calls, 2);
  assert.equal(again.tokens.total, 65140 + 1010);

  // Grok's totalTokens is input + output: its input holds cache writes as well as
  // reads, so a turn that writes the cache adds exactly that, nothing twice.
  appendFileSync(
    updates,
    userMsg("and the docs?", "p3") +
      "\n" +
      done("p3", "e-500", { inputTokens: 5000, outputTokens: 20, cachedReadTokens: 3000, cacheCreationTokens: 1500, totalTokens: 5020 }) +
      "\n",
  );
  engine.poll();
  const [third] = listSessions(db, integrations, new Map(), new Set());
  assert.equal(third.tokens.total, 65140 + 1010 + 5020);
  assert.equal(third.tokens.cacheWrite, 1500);
  assert.equal(third.tokens.input, 22144 + 1000 + 500);
});

test("the conversation joins streamed chunks and keeps tool calls between them", () => {
  const db = openDb(":memory:");
  const engine = new Engine(db, [grok]);
  engine.discover();
  engine.poll();
  const items = conversation(db, engine, `grok:${ID}`)!;
  assert.deepEqual(
    items.slice(0, 4).map((i) => [i.role, i.tool?.name ?? i.text]),
    [
      ["user", "what's in this folder?"],
      ["assistant", "I'll look at the folder."],
      ["assistant", "list_dir"],
      ["assistant", "It holds the project."],
    ],
  );
  assert.equal(new Set(items.map((i) => i.id)).size, items.length); // ids stay unique
  assert.deepEqual(
    joinChunks([
      { id: "a", role: "user", text: "x" },
      { id: "a", role: "user", text: "y" },
    ]),
    [{ id: "a", role: "user", text: "xy" }],
  );
});

test("open sessions come from active_sessions.json, the turn from the updates", () => {
  writeFileSync(
    join(root, "grok", "active_sessions.json"),
    JSON.stringify([
      { session_id: ID, pid: process.pid },
      { session_id: "gone", pid: 2 ** 22 + 12345 },
    ]),
  );
  assert.deepEqual([...grokOpenSessions()], [ID]);
  assert.equal(grokTurnOpen(updates), false);
  appendFileSync(updates, userMsg("one more", "p3") + "\n");
  assert.equal(grokTurnOpen(updates), true);
});

test("the workbench tells an open session from before the installation to open a new one", async () => {
  const { fileIdentity, installationFile } = await import("../src/grok-install.ts");
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const registry = join(root, "grok", "active_sessions.json");
  const opened = Date.parse("2026-12-10T08:00:00Z");
  writeFileSync(registry, JSON.stringify([{ session_id: ID, pid: process.pid, cwd: CWD, opened_at: new Date(opened).toISOString() }]));
  const footer = (installedAt?: number) => {
    const entry = { config: fileIdentity(join(root, "grok", "config.toml")), url: "https://127.0.0.1:4322/mcp/grok", ...(installedAt && { installedAt }) };
    writeFileSync(installationFile(dataDir), JSON.stringify({ schema: "grok-installation/1", installations: [entry] }));
    // The engine's own registry, new each time: what it read of the record is kept for a second.
    const ask = workbenchIntegrations(openDb(":memory:")).get("grok")!.workbench!.footer!;
    return ask({ sessionId: ID, state: "idle" } as Parameters<typeof ask>[0]);
  };
  const told = footer(opened + 60_000);
  assert.equal(told?.kind, "readonly");
  assert.match(told!.title, /^Open a new session to use Agent Connector/);
  assert.equal(footer(opened - 60_000), undefined, "opened after the installation: nothing to say");
  assert.equal(footer(), undefined, "an installation whose time isn't known");
  rmSync(installationFile(dataDir));
  writeFileSync(registry, JSON.stringify([{ session_id: ID, pid: process.pid }]));
});

test("Grok CLI's credits: its own sign-in, the billing period and on-demand use", async () => {
  const { grokQuota, grokSignIns, grokCreditWindows, GROK_BILLING, GROK_SETTINGS } = await import("../src/agents/grok-quota.ts");
  const jwt = (hours: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + hours * 3600 })).toString("base64url")}.s`;
  const auth = (key: string) =>
    writeFileSync(
      join(root, "grok", "auth.json"),
      JSON.stringify({ "https://auth.x.ai::u1": { key, refresh_token: "never-sent", email: "dev@example.com", user_id: "u1" } }),
    );
  const billing = {
    config: {
      creditUsagePercent: 37.5,
      currentPeriod: { start: "2026-11-01T00:00:00Z", end: "2026-11-08T00:00:00.000Z" },
      onDemandCap: { val: "2500" },
      onDemandUsed: { val: 500 },
      productUsage: [{ product: "GrokChat", usagePercent: 37.5 }, { product: "GrokBuild" }],
    },
  };
  const sent: Array<{ url: string; headers: any }> = [];
  const fake = (async (url: string, init: any) => {
    sent.push({ url, headers: init.headers });
    return new Response(JSON.stringify(url === GROK_SETTINGS ? { subscription_tier_display: "SuperGrok" } : billing), { status: 200 });
  }) as unknown as typeof fetch;

  auth(jwt(5));
  assert.equal(grokSignIns()[0].email, "dev@example.com");
  const r = (await grokQuota(fake).read())!;
  assert.deepEqual(r.account, { label: "dev@example.com", plan: "SuperGrok" });
  assert.deepEqual(
    r.windows.map((w) => [w.id, w.short, w.usedPercent]),
    [
      ["credits", "Week", 37.5],
      ["product:GrokChat", "Grok chat", 37.5],
      ["product:GrokBuild", "Grok CLI", 0],
      ["on-demand", "On-demand", 20],
    ],
  );
  assert.equal(r.windows[0].resetAt, Date.parse("2026-11-08T00:00:00Z"));
  assert.equal(sent[0].url, GROK_BILLING);
  assert.equal(sent[0].headers["x-xai-token-auth"], "xai-grok-cli");
  assert.match(sent[0].headers.authorization, /^Bearer h\./);
  assert.ok(sent.every((s) => !JSON.stringify(s).includes("never-sent"))); // the refresh token never leaves

  // An expired token is the CLI's state between runs: nothing is sent.
  sent.length = 0;
  auth(jwt(-1));
  const old = (await grokQuota(fake).read())!;
  assert.match(old.error!, /next time it runs/);
  assert.equal(old.renewalPending, true);
  assert.equal(sent.length, 0);

  assert.equal(grokCreditWindows({ config: {} }), null);
  rmSync(join(root, "grok", "auth.json"));
  assert.equal(await grokQuota(fake).read(), null); // not signed in: nothing shown
});

test("Grok Bot: bots, their conversations and the weekly quota, from the app's cache", async () => {
  const { cachePath, component, grokBotSessions, grokBotConversation, grokBotQuota, botTurnRunning, base32 } = await import("../src/agents/grok-bot.ts");
  const dir = join(root, "grok-bot");
  mkdirSync(dir, { recursive: true });
  const put = (key: string, schema: number, value: unknown) =>
    writeFileSync(cachePath(dir, key), `${JSON.stringify(key)}\n${JSON.stringify({ schemaVersion: schema, value })}`);
  const slot = "auth0|user_123";
  const acct = `sand.client.slice.account.${component(slot)}.`;
  assert.equal(component(slot), "auth0%7Cuser_123");
  assert.equal(base32(Buffer.from("f")), "my"); // RFC 4648 alphabet, lowercase, no padding

  assert.deepEqual(grokBotSessions(dir), []); // not signed in
  put("sand.client.slice.client-meta.account-slot", 1, slot);
  const now = Date.now();
  put(`${acct}roster.last-roster`, 4, {
    rows: [
      { id: "bot-1", name: "Portfolio Manager", title: "Portfolio Manager", createdAt: now - 9e6, lastActivityAt: now - 5000 },
      { id: "bot-2", name: "Helper", title: "Weekly report", createdAt: now - 9e6, updatedAt: now - 9e5 },
      { id: "../bad", name: "x" },
      { id: "bot-3", name: "Gone", isRemovedFromSidebar: true },
    ],
  });
  put(`${acct}transcript.replicas.bot-1`, 1, {
    entries: [
      { kind: "message", id: "u1", role: "user", content: "rebalance please", timestampMs: now - 6000 },
      { kind: "send-message", id: "s1", message: { type: "text", content: "On it." }, timestampMs: now - 5000 },
      {
        kind: "send-message",
        id: "s2",
        message: { type: "widget", widget: { prompt: "Which account?", options: [{ label: "IRA" }, { label: "Brokerage" }] } },
        timestampMs: now - 5000,
      },
      { kind: "send-message", id: "s3", message: { type: "connector", connector: "Robinhood" }, timestampMs: now - 5000 },
      { kind: "feedback", id: "f1", timestampMs: now - 5000 },
    ],
  });

  const sessions = grokBotSessions(dir);
  assert.deepEqual(
    grokBotSessions(dir, "bot-2"),
    sessions.filter((s) => s.sessionId === "bot-2"),
  );
  assert.deepEqual(grokBotSessions(dir, "unknown"), []);
  assert.deepEqual(
    sessions.map((s) => [s.key, s.title, s.state]),
    [
      ["grok-bot:bot-1", "Portfolio Manager", "running"], // replied 5 s ago: still within the quiet time
      ["grok-bot:bot-2", "Helper · Weekly report", "closed"],
    ],
  );
  assert.equal(sessions[0].tokens.total, 0); // the bots' tokens are only on Cursor's servers
  assert.deepEqual(
    grokBotConversation("bot-1", dir)!.map((i) => [i.role, i.tool?.name ?? i.text]),
    [
      ["user", "rebalance please"],
      ["assistant", "On it."],
      ["assistant", "Which account?\n• IRA\n• Brokerage"],
      ["assistant", "connect Robinhood"],
    ],
  );
  assert.equal(grokBotConversation("../bad", dir), null);
  assert.equal(
    botTurnRunning(
      [
        { kind: "message", role: "user", timestampMs: 0 },
        { kind: "send-message", timestampMs: 1 },
      ],
      60_000,
    ),
    false,
  );

  // The quota, as Grok Bot 1.3 caches it (schema 3).
  const reading = (extra: object = {}, readAt = now - 60_000) => ({
    kind: "present",
    selectedTeamId: null,
    expiresAtMs: now + 3600_000,
    reading: {
      readAtMs: readAt,
      usage: {
        percentUsed: 6.46,
        nextResetMs: now + 86400_000,
        isSandTrial: false,
        hasNonZeroIncludedLimit: true,
        isTeamSeat: false,
        onDemand: null,
        grokPlanLabel: "SuperGrok",
        ...extra,
      },
    },
  });
  put(`${acct}weekly-usage.cache`, 3, reading());
  const q = (await grokBotQuota(dir).read())!;
  assert.deepEqual(q.account, { plan: "SuperGrok" });
  assert.deepEqual(
    q.windows.map((w) => [w.short, w.usedPercent]),
    [["Week", 6.46]],
  );
  assert.equal(q.error, undefined);

  put(`${acct}weekly-usage.cache`, 3, reading({ onDemand: { limitCents: 2000, usedCents: 500 } }, now - 2 * 86400_000));
  const old = (await grokBotQuota(dir).read())!;
  assert.deepEqual(
    old.windows.map((w) => [w.short, w.usedPercent]),
    [
      ["Week", 6.46],
      ["Extra", 25],
    ],
  );
  assert.match(old.error!, /more than a day old/);

  put(`${acct}weekly-usage.cache`, 3, reading({ isTeamSeat: true }));
  assert.match((await grokBotQuota(dir).read())!.notice!, /no personal weekly limit/);
});

test("Grok Bot: a cache entry in a format not known is refused, and logged once without the account", async () => {
  const { cachePath, component, grokBotAccount, grokBotSessions, grokBotConversation, grokBotQuota } = await import("../src/agents/grok-bot.ts");
  const dir = join(root, "grok-bot-formats");
  mkdirSync(dir, { recursive: true });
  const slot = "auth0|user_private";
  const acct = `sand.client.slice.account.${component(slot)}.`;
  const keys = {
    account: "sand.client.slice.client-meta.account-slot",
    list: `${acct}roster.last-roster`,
    talk: `${acct}transcript.replicas.bot-1`,
    usage: `${acct}weekly-usage.cache`,
  };
  const put = (key: string, entry: object) => writeFileSync(cachePath(dir, key), `${JSON.stringify(key)}\n${JSON.stringify(entry)}`);
  const roster = { rows: [{ id: "bot-1", name: "Helper" }] };
  const talk = { entries: [{ kind: "message", id: "u1", role: "user", content: "hello", timestampMs: 1 }] };
  const usage = {
    kind: "present",
    selectedTeamId: null,
    reading: { readAtMs: Date.now(), usage: { percentUsed: 5, isSandTrial: false, hasNonZeroIncludedLimit: true } },
  };
  const good = () => {
    put(keys.account, { schemaVersion: 1, value: slot });
    put(keys.list, { schemaVersion: 4, value: roster });
    put(keys.talk, { schemaVersion: 1, value: talk });
    put(keys.usage, { schemaVersion: 2, value: usage }); // as Grok Bot before 1.1.0 wrote it
  };
  const logged: string[] = [];
  const { error } = console;
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    good();
    assert.equal(grokBotSessions(dir).length, 1);
    assert.equal(grokBotConversation("bot-1", dir)?.length, 1);
    assert.deepEqual(
      (await grokBotQuota(dir).read())!.windows.map((w) => w.usedPercent),
      [5],
    );
    // An entry that isn't there is no fault.
    rmSync(cachePath(dir, keys.talk));
    grokBotConversation("bot-1", dir);
    assert.equal(logged.length, 0);

    for (const schemaVersion of [9, 0, undefined]) {
      good();
      put(keys.usage, { schemaVersion, value: usage });
      assert.deepEqual((await grokBotQuota(dir).read())!.windows, []);
      put(keys.talk, { schemaVersion, value: talk });
      assert.equal(grokBotConversation("bot-1", dir)?.length ?? 0, 0);
      put(keys.list, { schemaVersion, value: roster });
      assert.deepEqual(grokBotSessions(dir), []);
      put(keys.account, { schemaVersion, value: slot });
      assert.equal(grokBotAccount(dir), undefined);
      assert.equal(await grokBotQuota(dir).read(), null);
    }
  } finally {
    console.error = error;
  }
  assert.equal(logged.length, 12); // four entries, three formats each, however often they were read
  assert.ok(logged.includes("[grok-bot] the cached weekly usage has a format this version can't read: schema 9"));
  assert.ok(logged.includes("[grok-bot] the cached bot list has a format this version can't read: no schema number"));
  assert.ok(logged.every((l) => !l.includes("user_private") && !l.includes("sand.client")));
});
