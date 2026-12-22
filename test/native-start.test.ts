import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { LaunchRefusal, NativeStarts } from "../src/native-start.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { listSessions, conversationView } from "../src/queries.ts";
import { Engine } from "../src/engine.ts";
import { EventEmitter } from "node:events";
import { claudeEnvironment, claudeStart, createCodexThread, nativeEnvironment, startInteractive } from "../src/agents/native-start.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import type { JsonProcess } from "../src/quotas.ts";
import { openDb } from "../src/db.ts";

function fixture() {
  const flags = { allowed: true, identity: "root-a", started: 0, available: true };
  const integrations = new Integrations().register({ id: "other" }).register({
    id: "sample",
    name: "Example",
    replies: {
      send() {
        throw Error("no prompt");
      },
      status: () => undefined,
    },
    workbench: {
      nativeStart: {
        note: "Native",
        unavailable: () => (flags.available ? undefined : "not installed"),
        async open(root, name, check) {
          assert.equal(root, "project");
          assert.equal(name, "New");
          await Promise.resolve();
          check();
          flags.started++;
          return "thread";
        },
      },
    },
  });
  const service = new NativeStarts(integrations, { providerReady: () => flags.allowed }, (p) => (p === "project" ? flags.identity : null));
  return { service, flags, preview: () => service.preview("project").token! };
}

test("native launch uses one current desktop confirmation and exact provider, never a prompt", async () => {
  const { service, flags, preview } = fixture();
  assert.ok(service.preview("absent").error);
  assert.deepEqual(
    service.preview("project").options?.map((o) => o.id),
    ["sample"],
  );
  await assert.rejects(service.open(preview(), "other", "New"));
  for (const name of ["", "--danger", 'x"y', "ends\\", "bad\nname", "x".repeat(81)]) await assert.rejects(service.open(preview(), "sample", name));
  const token = preview();
  const first = service.open(token, "sample", "New");
  const concurrent = service.open(preview(), "sample", "New");
  await assert.rejects(concurrent, /opening/);
  assert.deepEqual(await first, { key: "sample:thread", project: "project" });
  await assert.rejects(service.open(token, "sample", "New"));
  assert.equal(flags.started, 1);
});
test("native launch rechecks directory identity, provider availability and billing immediately before dispatch", async () => {
  const { service, flags, preview } = fixture();
  const held = preview();
  flags.identity = "replaced";
  await assert.rejects(service.open(held, "sample", "New"));
  flags.available = false;
  await assert.rejects(service.open(preview(), "sample", "New"), /installed/);
  flags.available = true;
  const starting = service.open(preview(), "sample", "New");
  flags.allowed = false;
  await assert.rejects(starting, (e) => e instanceof LaunchRefusal && /Provider Managed/.test(e.message));
  assert.ok(service.preview("project").options?.[0].disabled);
  await assert.rejects(service.open(preview(), "sample", "New"));
  assert.equal(flags.started, 0);
});

test("Codex opens an empty native rollout only after durable identity confirmation", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-blank-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "sessions"));
  const id = randomUUID(),
    file = join(root, "sessions", "rollout-" + id + ".jsonl");
  const meta = { type: "session_meta", payload: { id, cwd: root, originator: "agent_connector" } };
  const thread = { id, path: file, ephemeral: false, turns: [], name: "Test", cwd: root };
  const methods: string[] = [];
  let closed = 0,
    answer: unknown;
  const mock: JsonProcess = {
    send(m: any) {
      methods.push(m.method);
      if (m.method === "thread/start") assert.deepEqual(m.params, { cwd: root });
      if (m.method === "thread/name/set") assert.deepEqual(m.params, { threadId: id, name: "Test" });
      answer = { id: m.id, result: { thread } };
    },
    async next(want) {
      assert.equal(want({ id: -1 }), false);
      assert.ok(want(answer));
      return answer;
    },
    stderr: () => "",
    close() {
      closed++;
    },
  };
  const run = () => createCodexThread(mock, root, root, "Test", () => {});
  writeFileSync(file, JSON.stringify(meta));
  assert.equal(await run(), id);
  assert.deepEqual(methods, ["initialize", "initialized", "thread/start", "thread/name/set", "thread/read"]);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const provider = codexIntegration(db, { threadOpen: () => false });
  assert.equal(provider.workbench?.state?.(id, file, Date.now(), new Map(), "agent_connector"), "idle");
  db.prepare("INSERT INTO sessions (key,agent,session_id,file,cwd,updated_at) VALUES (?,?,?,?,?,?)").run("codex:" + id, "codex", id, file, root, Date.now());
  assert.equal((await provider.sessions?.eligibility(id))?.ok, false);
  writeFileSync(file, JSON.stringify({ ...meta, payload: { ...meta.payload, id: randomUUID() } }));
  await assert.rejects(run(), /confirm/);
  writeFileSync(file, JSON.stringify(meta) + "\n" + JSON.stringify({ type: "event_msg", payload: { type: "thread_name_updated" } }));
  assert.equal(await run(), id);
  writeFileSync(file, JSON.stringify(meta) + "\n{}");
  await assert.rejects(run(), /confirm/);
  assert.equal(closed, 4);
  assert.equal(codexIntegration(db).workbench?.state?.(id, file, Date.now(), new Map(), "agent_connector"), undefined);
});
test("native clients only inherit Windows profile and system paths", () => {
  assert.deepEqual(
    nativeEnvironment({
      Path: "path",
      SystemRoot: "windows",
      USERPROFILE: "user",
      ANTHROPIC_API_KEY: "dummy",
      OPENAI_API_KEY: "dummy",
      NODE_OPTIONS: "unrelated",
      HTTPS_PROXY: "proxy",
      AGENT_CONNECTOR_DATA: "other",
      CODEX_HOME: "other",
      CLAUDE_CONFIG_DIR: "other",
    }),
    { Path: "path", SystemRoot: "windows", USERPROFILE: "user" },
  );
});

test("Claude keeps default profile discovery unless the owner explicitly selected a config directory", () => {
  const source = { USERPROFILE: "owner", ANTHROPIC_API_KEY: "dummy", CODEX_HOME: "unrelated" };
  assert.deepEqual(claudeEnvironment(source), { USERPROFILE: "owner" });
  assert.deepEqual(claudeEnvironment({ ...source, CLAUDE_CONFIG_DIR: "custom profile" }), {
    USERPROFILE: "owner",
    CLAUDE_CONFIG_DIR: "custom profile",
  });
});

test("verified interactive session with no transcript appears once, requires a live check-in and yields to the ledger", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const key = "native:one";
  let indexed = false;
  const integrations = new Integrations().register({
    id: "native",
    workbench: {
      state: (_id, _file, _at, live) => live.get("one")?.status ?? "closed",
      nativeStart: {
        unavailable: () => undefined,
        note: "test",
        open: async () => "one",
        beforeLog: () => (indexed ? [] : [{ sessionId: "one", title: "Waiting", cwd: "project", at: 12 }]),
        indexed: () => {
          indexed = true;
        },
      },
    },
  });
  const live = new Map([["one", { sessionId: "one", pid: 42, status: "idle" as const }]]);
  const lookup = (connected: boolean) => listSessions(db, integrations, live, new Set(), 1, connected ? new Set([key]) : new Set(), key);
  assert.deepEqual(lookup(false), []);
  assert.equal(lookup(true)[0]?.title, "Waiting");
  assert.deepEqual(conversationView(db, new Engine(db, []), key, 30, true, null, integrations)?.items, []);
  assert.equal(db.prepare("SELECT key FROM sessions").get(), undefined);
  db.prepare("INSERT INTO sessions (key,agent,session_id,title,cwd,updated_at) VALUES (?,?,?,?,?,?)").run(key, "native", "one", "Real", "project", 20);
  const rows = lookup(true);
  assert.deepEqual(
    rows.map((r) => r.title),
    ["Real"],
  );
  assert.ok(indexed);
});
test("late Claude startup needs the launched ID, native project and check-in without another terminal", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-terminal-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const terminal = new EventEmitter();
  let launched = "",
    checkedIn = false,
    cwd = "",
    launches = 0;
  const adapter = claudeStart(
    { canReach: (id) => checkedIn && id === launched },
    async (path, id, title, check) => {
      check();
      assert.equal(path, root);
      assert.equal(title, "Two words");
      launched = id;
      launches++;
      return terminal;
    },
    async () => new Map([[launched, { cwd }]]),
  );
  const start = () => adapter.open(root, "Two words", () => {});
  const id = await start();
  assert.deepEqual(adapter.beforeLog?.(), []);
  await assert.rejects(start(), /already starting/);
  assert.equal(await adapter.ready?.(id, root), false);
  checkedIn = true;
  assert.equal(await adapter.ready?.(randomUUID(), root), false);
  assert.equal(await adapter.ready?.(id, root), false);
  cwd = root;
  assert.equal(await adapter.ready?.(id, root), true);
  assert.equal(adapter.beforeLog?.()[0]?.sessionId, id);
  checkedIn = false;
  assert.deepEqual(adapter.beforeLog?.(), []);
  terminal.emit("exit");
  checkedIn = true;
  assert.deepEqual(adapter.beforeLog?.(), []);
  assert.equal(launches, 1);
});

test("Windows console waits for final admission and never releases a refused launch", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-console [dry]-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let checks = 0;
  const refused = new LaunchRefusal("no longer eligible");
  await assert.rejects(
    startInteractive(root, join(root, "absent.exe"), nativeEnvironment(), randomUUID(), "Two words", () => {
      checks++;
      throw refused;
    }),
    (e) => e === refused,
  );
  assert.equal(checks, 1);
});

test("a Claude pin failure permits immediate retry and preserves a different pending launch", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-pin-")));
  const env = process.env;
  t.after(() => {
    process.env = env;
    rmSync(root, { recursive: true, force: true });
  });
  const other = join(root, "other");
  mkdirSync(other);
  const channel = { canReach: () => false };
  const recheck = () => assert.fail("No terminal should be released");
  const pending = claudeStart(channel, async () => {
    throw Error("lost acknowledgement");
  });
  pending.restore!(root);
  await assert.rejects(pending.open(other, "Pending", recheck), /lost acknowledgement/);
  const record = join(root, "claude-pending-starts.json");
  const before = readFileSync(record, "utf8");
  // The production launcher can see only the empty fixture directory on PATH.
  process.env = { PATH: other };
  const adapter = claudeStart(channel);
  adapter.restore!(root);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(adapter.open(root, "Retry", recheck), (error) => error instanceof LaunchRefusal && /installation/i.test(error.message));
    assert.equal(readFileSync(record, "utf8"), before);
    await assert.rejects(adapter.open(other, "Pending", recheck), /already starting/);
  }
});

test("only definite Claude launch refusals clear the pending guard", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-lost-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let attempts = 0;
  let started = "";
  const adapter = claudeStart(
    { canReach: () => true },
    async (_root, id) => {
      if (++attempts === 1) throw new LaunchRefusal("before start");
      started = id;
      throw Error("lost acknowledgement");
    },
    async () => new Map([[started, { cwd: root }]]),
  );
  adapter.restore!(root);
  const start = () => adapter.open(root, "Disposable", () => {});
  await assert.rejects(start(), /before start/);
  await assert.rejects(start(), /lost acknowledgement/);
  await assert.rejects(start(), /already starting/);
  assert.equal(attempts, 2);
  await adapter.reconnect!();
  assert.equal(adapter.beforeLog!()[0]?.sessionId, started);
});

test("Claude overlapping detail and list reads cannot restore stale evidence or erase newer results", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-delay-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let reachable = true;
  const live = new Map<string, { cwd: string }>();
  const pending: ReturnType<typeof Promise.withResolvers<typeof live>>[] = [];
  let launches = 0;
  const adapter = claudeStart(
    { canReach: () => reachable },
    async () => {
      launches++;
      return new EventEmitter();
    },
    () => {
      const next = Promise.withResolvers<typeof live>();
      pending.push(next);
      return next.promise;
    },
  );
  const id = await adapter.open(root, "Test", () => {});
  live.set(id, { cwd: root });
  const rows = () => adapter.beforeLog!().length;
  const initial = adapter.ready!(id, root);
  pending[0].resolve(live);
  assert.ok(await initial);
  const earlier = adapter.reconnect!();
  assert.equal(rows(), 1);
  const newer = adapter.ready!(id, root);
  pending[2].resolve(new Map());
  assert.equal(await newer, false);
  assert.equal(rows(), 0);
  pending[1].resolve(live);
  await earlier;
  assert.equal(rows(), 0);

  const detail = adapter.ready!(id, root);
  const list = adapter.reconnect!();
  pending[4].resolve(live);
  await list;
  pending[3].resolve(new Map());
  assert.equal(await detail, false);
  assert.equal(rows(), 1);
  const failed = adapter.ready!(id, root);
  pending[5].reject(Error("unavailable"));
  assert.equal(await failed, false);
  assert.equal(rows(), 1);

  const delayed = adapter.ready!(id, root);
  reachable = false;
  assert.equal(await adapter.ready!(id, root), false);
  reachable = true;
  pending[6].resolve(live);
  assert.equal(await delayed, false);
  assert.equal(rows(), 0);
  assert.equal(launches, 1);
});

test("desktop restart recovers only launched, verified, checked-in Claude sessions without replay", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-reconnect-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = openDb(":memory:");
  t.after(() => db.close());
  let launches = 0;
  let checkedIn = false;
  const native = new Map<string, { cwd: string; name: string }>();
  const restart = () => {
    const adapter = claudeStart(
      { canReach: () => checkedIn },
      async (_root, _id, _name, check) => {
        check();
        launches++;
        return new EventEmitter();
      },
      async () => native,
    );
    adapter.restore!(root);
    return adapter;
  };
  const first = restart();
  const id = await first.open(root, "Private title", () => {});
  const key = "claude:" + id;
  const saved = readFileSync(join(root, "claude-pending-starts.json"), "utf8");
  assert.ok(!saved.includes("Private title") && !saved.includes("ac-reconnect-"));
  const second = restart();
  await assert.rejects(
    second.open(root, "Private title", () => {}),
    /already starting/,
  );
  const other = randomUUID();
  native.set(other, { cwd: root, name: "Unrelated" });
  native.set(id, { cwd: root, name: "Private title" });
  assert.equal(await second.ready!(id, root), false);
  checkedIn = true;
  assert.equal(await second.ready!(id, root), true);
  assert.deepEqual(
    second.beforeLog!().map((s) => s.sessionId),
    [id],
  );
  const third = restart();
  assert.deepEqual(third.beforeLog!(), []);
  await third.reconnect!();
  const providers = new Integrations().register({ id: "claude", workbench: { nativeStart: third, state: () => "idle" } });
  const lookup = () => listSessions(db, providers, new Map(), new Set([key]), 10, new Set([key]));
  assert.deepEqual(
    lookup().map((s) => [s.key, s.title, s.state]),
    [[key, "Private title", "waiting"]],
  );
  assert.deepEqual(conversationView(db, new Engine(db, []), key, 30, true, null, providers)?.items, []);
  assert.equal(db.prepare("SELECT key FROM sessions").get(), undefined);
  native.set(id, { cwd: tmpdir(), name: "Different project" });
  await third.reconnect!();
  assert.deepEqual(lookup(), []);
  native.set(id, { cwd: root, name: "Private title" });
  await third.reconnect!();
  assert.equal(lookup().length, 1);
  db.prepare("INSERT INTO sessions (key,agent,session_id,title,cwd,updated_at) VALUES (?,?,?,?,?,?)").run(key, "claude", id, "Indexed", root, Date.now());
  assert.deepEqual(
    lookup().map((s) => s.title),
    ["Indexed"],
  );
  const fourth = restart();
  await fourth.reconnect!();
  assert.deepEqual(fourth.beforeLog!(), []);
  assert.equal(launches, 1);
});
