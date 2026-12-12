// Replies into a Claude Code session: the shared folder the engine and the
// plugin use, and the server's reply endpoint. The plugin is played by this
// test (it writes the check-in and settles prompt files as the plugin does).
import { freePort, APP_BEARER, WORKBENCH_KEY, WORKBENCH_INSTANCE, wb } from "./workbench-client.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-reply-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none"); // never the real Grok Bot cache
process.env.GROK_HOME ??= join(root, "grok");
process.env.DSH_HOME ??= join(root, "dsh");

const { ClaudeChannel, CHECK_IN_LIFETIME_MS } = await import("../src/claude-channel.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { Requests } = await import("../src/requests.ts");
const { startServer } = await import("../src/server.ts");
const { Integrations } = await import("../src/messaging/integration.ts");

const SESSION = "0b6c2f1e-4a5d-4c3b-9e8f-1a2b3c4d5e6f";

function checkIn(dir: string, id: string, extra: object = {}, at = Date.now()) {
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions", `${id}.json`), JSON.stringify({ at, version: "test", protocol: 1, ...extra }));
}

/** Plays the plugin: claims and settles one prompt file. */
function settle(dir: string, id: string, promptId: string, what: object) {
  const path = join(dir, "prompts", id, `${promptId}.json`);
  const v = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ id: v.id, at: v.at, takenAt: Date.now(), ...what }));
}

test("only sessions that checked in recently and have not ended are reachable", () => {
  const dir = join(root, "c1");
  const channel = new ClaudeChannel(dir);
  assert.equal(channel.reachable().size, 0); // no folder yet
  checkIn(dir, "fresh");
  checkIn(dir, "stale", {}, Date.now() - CHECK_IN_LIFETIME_MS - 1000);
  checkIn(dir, "gone", { ended: Date.now() });
  writeFileSync(join(dir, "sessions", "broken.json"), "{ half");
  assert.deepEqual([...channel.reachable()], ["fresh"]);
});

test("words are left for a reachable session and their status follows the plugin", () => {
  const dir = join(root, "c2");
  const channel = new ClaudeChannel(dir);
  assert.match((channel.leave(SESSION, "hi") as any).error, /isn't reachable/);
  checkIn(dir, SESSION);
  assert.match((channel.leave(SESSION, "   ") as any).error, /Nothing/);
  assert.match((channel.leave(SESSION, "/clear") as any).error, /Slash commands/);
  assert.match((channel.leave("../etc", "hi") as any).error, /Not a session id/);

  const left = channel.leave(SESSION, "  please run the tests  ") as { id: string };
  assert.ok(left.id);
  const file = JSON.parse(readFileSync(join(dir, "prompts", SESSION, `${left.id}.json`), "utf8"));
  assert.equal(file.text, "please run the tests");
  assert.ok(file.expiresAt > file.at);
  assert.deepEqual(channel.status(SESSION, left.id), { id: left.id, state: "waiting" });

  settle(dir, SESSION, left.id, {});
  assert.equal(channel.status(SESSION, left.id)!.state, "taken");
  settle(dir, SESSION, left.id, { startedAt: Date.now() });
  assert.equal(channel.status(SESSION, left.id)!.state, "started");
  // The plugin drops the words from disk once it has them.
  assert.equal(JSON.parse(readFileSync(join(dir, "prompts", SESSION, `${left.id}.json`), "utf8")).text, undefined);

  const other = channel.leave(SESSION, "second") as { id: string };
  settle(dir, SESSION, other.id, { refused: "expired" });
  assert.deepEqual(channel.status(SESSION, other.id), { id: other.id, state: "refused", reason: "expired" });
  assert.equal(channel.status(SESSION, "no-such-id"), undefined);
});

test("tidy removes settled prompts after a while and keeps waiting ones", () => {
  const dir = join(root, "c3");
  const channel = new ClaudeChannel(dir);
  checkIn(dir, SESSION);
  const done = (channel.leave(SESSION, "done") as { id: string }).id;
  const open = (channel.leave(SESSION, "open") as { id: string }).id;
  settle(dir, SESSION, done, { startedAt: Date.now() });
  const old = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(join(dir, "prompts", SESSION, `${done}.json`), old, old);
  channel.tidy();
  assert.deepEqual(readdirSync(join(dir, "prompts", SESSION)), [`${open}.json`]);
});

test("the reply endpoint needs the key, checks the session, and reports status", async () => {
  const dir = join(root, "c4");
  const channel = new ClaudeChannel(dir);
  const port = await freePort();
  const db = openDb(":memory:");
  const server = startServer({
    db,
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: join(root, "web"),
    dataDir: join(root, "data"),
    port,
    // A synthetic, verified recipient exercises the transport. Real queued sessions lack this proof.
    integrations: new Integrations({ billing: new (await import("../src/billing.ts")).Billing(db) })
      .register({
        ...(await import("../src/messaging/integrations/claude.ts")).claudeIntegration(channel),
        billing: { verify: () => ({ source: "subscription", paidFallback: false }) },
      })
      .register((await import("../src/messaging/integrations/codex.ts")).codexIntegration(db)),
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  const key = encodeURIComponent(`claude:${SESSION}`);
  try {
    const post = (path: string, body: unknown, withKey = true) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(withKey ? { authorization: APP_BEARER } : {}) },
        body: JSON.stringify(body),
      });

    assert.equal((await post(`/api/sessions/${key}/reply`, { text: "hi" }, false)).status, 401);
    assert.equal((await post(`/api/sessions/${encodeURIComponent("grok:abc")}/reply`, { text: "hi" })).status, 400); // no way in
    assert.equal((await post(`/api/sessions/${encodeURIComponent("codex:abc")}/reply`, { text: "hi" })).status, 409); // not a thread
    const unreachable = await post(`/api/sessions/${key}/reply`, { text: "hi" });
    assert.equal(unreachable.status, 409);
    assert.match((await unreachable.json()).error, /isn't reachable/);

    checkIn(dir, SESSION);
    for (const body of [{}, { text: null }, { text: 7 }, { text: { message: "carry on" } }, { text: "  " }]) {
      const invalid = await post(`/api/sessions/${key}/reply`, body);
      assert.equal(invalid.status, 400, JSON.stringify(body));
      assert.equal(typeof (await invalid.json()).error, "string");
    }
    assert.equal(existsSync(join(dir, "prompts", SESSION)), false);

    const ok = await post(`/api/sessions/${key}/reply`, { text: "carry on" });
    assert.equal(ok.status, 200);
    const { id } = await ok.json();
    assert.deepEqual(await (await fetch(`${base}/api/sessions/${key}/reply/${id}`, wb())).json(), { id, state: "waiting" });
    settle(dir, SESSION, id, { startedAt: Date.now() });
    assert.equal((await (await fetch(`${base}/api/sessions/${key}/reply/${id}`, wb())).json()).state, "started");
    assert.equal((await fetch(`${base}/api/sessions/${key}/reply/nope`, wb())).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("registered integration ids are unambiguous session-key prefixes", () => {
  for (const id of ["", "bad:id", "two words", "a".repeat(41), undefined, 42]) {
    assert.throws(() => new Integrations().register({ id: id as string }));
  }
  const registry = new Integrations().register({ id: "fixture-2" });
  assert.equal(registry.get("fixture-2")?.id, "fixture-2");
  assert.equal(registry.get("constructor"), undefined);
  assert.throws(() => registry.register({ id: "fixture-2" }));
  const db = openDb(":memory:");
  try {
    const reader = { id: "fixture-2", name: "Fixture", discover: () => [], parseLine() {} };
    assert.equal(new Engine(db, [reader]).agent(reader.id), reader);
    assert.throws(() => new Engine(db, [{ ...reader, id: "bad:id" }]));
    assert.throws(() => new Engine(db, [reader, reader]));
  } finally {
    db.close();
  }
});

test("a registered workbench channel serves raw replies and receipts without messaging tools or a live agent identity", async (t) => {
  const { channelReplies } = await import("../src/messaging/channel-delivery.ts");
  const dir = join(root, "custom-channel");
  const db = openDb(":memory:");
  const port = await freePort();
  const integrations = new Integrations().register({ id: "fixture", replies: channelReplies(new ClaudeChannel(dir)) });
  checkIn(dir, SESSION);
  db.prepare("INSERT INTO sessions(key, agent, session_id, updated_at) VALUES (?, ?, ?, ?)").run("fixture:" + SESSION, "fixture", SESSION, 1);
  const server = startServer({
    db,
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: root,
    dataDir: join(root, "fixture-data"),
    port,
    integrations,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((ok) => server.once("listening", ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
  });
  const base = `http://127.0.0.1:${port}/api/sessions`;
  const [session] = await (await fetch(base, wb())).json();
  assert.equal(session.key, "fixture:" + SESSION);
  assert.equal(session.reachable, true);
  assert.equal(session.state, "idle");
  const url = base + "/" + encodeURIComponent(session.key) + "/reply";
  const result = await fetch(url, wb({ method: "POST", body: JSON.stringify({ text: "  keep these words  " }) }));
  assert.equal(result.status, 200);
  const { id } = await result.json();
  const file = JSON.parse(readFileSync(join(dir, "prompts", SESSION, id + ".json"), "utf8"));
  assert.equal(file.text, "keep these words");
  settle(dir, SESSION, id, { refused: "expired" });
  assert.deepEqual(await (await fetch(url + "/" + id, wb())).json(), { id, state: "refused", reason: "expired" });
  assert.equal((await fetch(base + "/fixture:another/reply/" + id, wb())).status, 404);
  for (const prefix of ["unknown", "constructor"]) {
    assert.equal((await fetch(base + "/" + prefix + ":another/reply", wb({ method: "POST", body: JSON.stringify({ text: "hi" }) }))).status, 400);
  }
});
