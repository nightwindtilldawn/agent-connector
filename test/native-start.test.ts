import "./empty-homes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { LaunchRefusal, NativeStarts, UNVERIFIED_MODEL } from "../src/native-start.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { listSessions, conversationView } from "../src/queries.ts";
import { Engine } from "../src/engine.ts";
import { EventEmitter } from "node:events";
import {
  claudeCommandLine,
  claudeEnvironment,
  claudeStart,
  claudeTranscriptWritten,
  createCodexThread,
  reviewCodexThread,
  nativeEnvironment,
  startInteractive,
} from "../src/agents/native-start.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import type { JsonProcess } from "../src/quotas.ts";
import { claudeModelArguments, claudeModels, codexModels } from "../src/agents/native-models.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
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

function modelFixture() {
  const flags = { allowed: true, reads: 0, fail: false, installed: true, opened: [] as unknown[][] };
  const integrations = new Integrations().register({
    id: "sample",
    replies: { send: () => ({ error: "no prompt" }), status: () => undefined },
    workbench: {
      nativeStart: {
        note: "Native",
        modelNote: "Also saved.",
        unavailable: () => undefined,
        async models() {
          flags.reads++;
          if (flags.fail) throw Error("private detail");
          const models = [
            { id: "fast-1", name: " Fast ", description: "Quick" },
            { id: "fast-1", name: "Duplicate" },
            { id: 'x" --danger', name: "Injected" },
            { id: "--flag", name: "Flag" },
            { id: "", name: "Empty" },
            { id: "deep[1m]", name: "" },
          ];
          return { models, current: () => flags.installed };
        },
        async open(...args) {
          args[2]();
          flags.opened.push([args.length, args[3]]);
          return "thread";
        },
      },
    },
  });
  const service = new NativeStarts(integrations, { providerReady: () => flags.allowed }, () => "root");
  return { service, flags, integrations, preview: () => service.preview("project").token! };
}

test("a new session takes only a model its own preview offered, and none unless the owner picks one", async () => {
  const { service, flags, preview } = modelFixture();
  const { options } = service.preview("project");
  assert.deepEqual([options?.[0].models, options?.[0].modelNote, flags.reads], [true, "Also saved.", 0]);
  const token = preview();
  const [list, again] = await Promise.all([service.models(token, "sample"), service.models(token, "sample")]);
  assert.deepEqual(list, [
    { id: "fast-1", name: "Fast", description: "Quick" },
    { id: "deep[1m]", name: "deep[1m]" },
  ]);
  assert.deepEqual([again, flags.reads], [list, 1]);
  await service.open(token, "sample", "New", "deep[1m]");
  await service.open(preview(), "sample", "New");
  assert.deepEqual(flags.opened, [
    [4, "deep[1m]"],
    [3, undefined],
  ]);
  // Never listed under this preview, refused by the filter, or simply unknown.
  await assert.rejects(service.open(preview(), "sample", "New", "fast-1"), LaunchRefusal);
  for (const model of ["--flag", 'x" --danger', "", "other"]) {
    const token = preview();
    await service.models(token, "sample");
    await assert.rejects(service.open(token, "sample", "New", model), (e) => e instanceof LaunchRefusal && /wasn't offered/.test(e.message));
  }
  assert.equal(flags.opened.length, 2);
});

// Team's worker creation through Claude Code's own adapter (docs/team-workers.md), with nothing of a real client: the
// terminal, the client's table of live sessions and its model list are all stand-ins.
test("whether Claude Code wrote a transcript: no such folder or file is a no, and a lookup that failed is not", (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-transcripts-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "0a1b2c3d-0000-4000-8000-000000000001";
  // No folder of transcripts at all, then one with a project's folder and no file for this conversation.
  assert.equal(claudeTranscriptWritten(id, home), false);
  mkdirSync(join(home, "projects", "one-project"), { recursive: true });
  writeFileSync(join(home, "projects", "not-a-folder"), "");
  assert.equal(claudeTranscriptWritten(id, home), false);
  writeFileSync(join(home, "projects", "one-project", `${id}.jsonl`), "{}\n");
  assert.equal(claudeTranscriptWritten(id, home), true);
  assert.equal(claudeTranscriptWritten("0a1b2c3d-0000-4000-8000-000000000002", home), false);
  // A project's folder that is a junction to another place: a transcript written through it is found all the same.
  const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-claude-linked-")));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const linked = "0a1b2c3d-0000-4000-8000-000000000003";
  symlinkSync(elsewhere, join(home, "projects", "linked-project"), "junction");
  assert.equal(claudeTranscriptWritten(linked, home), false);
  writeFileSync(join(elsewhere, `${linked}.jsonl`), "{}\n");
  assert.equal(claudeTranscriptWritten(linked, home), true);
  // A lookup that fails for another reason than "there is none" answers nothing: it throws, and the caller (untouched)
  // takes that as not blank. A name no file system takes stands in for a folder that can't be read.
  assert.throws(() => claudeTranscriptWritten("not\0a-name", home));
  assert.throws(() => claudeTranscriptWritten(id, "not\0a-home"));
});

test("Claude Code's adapter starts a blank worker: a new id, the reviewed model, the reviewed folder, and nothing ready before its own check-in", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-worker-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const world = {
    installed: true,
    checkedIn: new Set<string>(),
    cwd: new Map<string, string>(),
    launches: [] as Array<{ id: string; name: string; model?: string }>,
    /** Conversations the client has written a transcript for, and whether its folder can be read at all. */
    written: new Set<string>(),
    readable: true,
  };
  const terminal = new EventEmitter();
  const adapter = claudeStart(
    { canReach: (id) => world.checkedIn.has(id) },
    async (path, id, name, check, model) => {
      check();
      assert.equal(path, root);
      world.launches.push({ id, name, model });
      return terminal;
    },
    async () => new Map([...world.cwd].map(([id, cwd]) => [id, { cwd }])),
    { unavailable: () => undefined, models: async () => ({ models: [{ id: "steady-1", name: "Steady" }], current: () => world.installed }) },
    (id) => {
      if (!world.readable) throw new Error("the folder can't be listed");
      return world.written.has(id);
    },
  );
  assert.equal(adapter.blankWorker, true);
  // It says itself that it can't confirm the model: its contract is the narrower one, which the owner accepts or not.
  assert.equal(adapter.modelUnverified, true);
  const billing = { ready: true };
  const integrations = new Integrations().register({
    id: "sample",
    replies: { send: () => ({ error: "no prompt" }), status: () => undefined },
    workbench: { nativeStart: adapter },
  });
  const service = new NativeStarts(integrations, { providerReady: () => billing.ready }, (p) => (p === root ? "identity" : null));
  const lease = async (model = "steady-1") => {
    const token = service.preview(root).token!;
    await service.models(token, "sample");
    return service.delegate(root, { token, id: "sample", model, unverifiedModel: true }, Date.now() + 60_000);
  };

  // Without the owner's acceptance that the model can't be confirmed, nothing is delegated, and the preview is spent:
  // the engine never assumes it, and what the owner is offered says that it is needed.
  assert.deepEqual(
    service.preview(root).options!.map((o) => [o.id, (o as { modelUnverified?: true }).modelUnverified]),
    [["sample", true]],
  );
  const unaccepted = service.preview(root).token!;
  await service.models(unaccepted, "sample");
  await assert.rejects(service.delegate(root, { token: unaccepted, id: "sample", model: "steady-1" }, Date.now() + 60_000), (error: Error) => {
    assert.ok(error instanceof LaunchRefusal);
    assert.equal(error.message, UNVERIFIED_MODEL);
    return true;
  });
  await assert.rejects(
    service.delegate(root, { token: unaccepted, id: "sample", model: "steady-1", unverifiedModel: true }, Date.now() + 60_000),
    LaunchRefusal,
  );

  // A model the installation didn't offer, a preview used twice and a project that isn't the reviewed one start nothing.
  await assert.rejects(lease("other-model"), /wasn't offered/);
  const spent = service.preview(root).token!;
  await service.models(spent, "sample");
  await service.delegate(root, { token: spent, id: "sample", model: "steady-1", unverifiedModel: true }, Date.now() + 60_000);
  await assert.rejects(service.delegate(root, { token: spent, id: "sample", model: "steady-1", unverifiedModel: true }, Date.now() + 60_000), LaunchRefusal);
  assert.equal(world.launches.length, 0);

  const start = await lease();
  let authorized = 0;
  const key = await start.open("Worker one", () => void authorized++);
  const [launch] = world.launches;
  assert.deepEqual([key, launch.name, launch.model, world.launches.length], [`sample:${launch.id}`, "Worker one", "steady-1", 1]);
  assert.match(launch.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(authorized >= 1, "the leader's authorization is asked again right before the launch");
  // No prompt was given, so no turn began. The session is nothing yet: not checked in, and in no verified folder.
  assert.equal(await adapter.ready?.(launch.id, root), false);
  assert.deepEqual(adapter.beforeLog?.(), []);
  world.checkedIn.add(launch.id);
  world.cwd.set(launch.id, join(root, ".."));
  assert.equal(await adapter.ready?.(launch.id, root), false, "another folder than the reviewed one");
  // What the way to a first offer asks (WorkerStart.untouched): not before its folder is verified, and never in another.
  assert.equal(await start.untouched(key), false, "in no verified folder yet");
  world.cwd.set(launch.id, root);
  // The lease asks the adapter itself (WorkerStart.ready), as the engine does on the way to an offer: nothing else,
  // such as a page that polls, has to have asked first for the folder to be known.
  assert.equal(await start.untouched(key), false, "nobody asked the adapter yet");
  assert.equal(await start.ready(`other:${launch.id}`), false, "another adapter's session is not this lease's to ask about");
  assert.equal(await start.untouched(key), false);
  assert.equal(await start.ready(key), true);
  assert.equal(await start.untouched(key), true);
  // An id the adapter never made, another adapter's session, and another project are not its blank conversation.
  assert.equal(await start.untouched(`sample:${randomUUID()}`), false);
  assert.equal(await start.untouched(`other:${launch.id}`), false);
  assert.equal(await adapter.untouched?.(launch.id, join(root, "..")), false);
  // Somebody typed into the terminal first. The client's own transcript says so at once, before anything has indexed
  // it and whoever looks: it is an ordinary session from then on.
  const used = await (await lease()).open("Worker used", () => {});
  world.checkedIn.add(used.slice("sample:".length));
  world.cwd.set(used.slice("sample:".length), root);
  assert.equal(await adapter.ready?.(used.slice("sample:".length), root), true);
  assert.equal(start.untouched(used), true);
  world.readable = false;
  assert.equal(start.untouched(used), false, "a folder that can't be read says nothing, so it is not blank");
  world.readable = true;
  world.written.add(used.slice("sample:".length));
  assert.equal(start.untouched(used), false, "a conversation that was used is never offered work as a blank worker");
  assert.equal(start.untouched(key), true, "another conversation's transcript says nothing of this one");
  // Once its transcript is indexed the adapter keeps nothing of it either.
  world.written.delete(used.slice("sample:".length));
  adapter.indexed?.(used.slice("sample:".length));
  assert.equal(start.untouched(used), false);

  // What changed since the owner's review refuses the launch before any terminal: the installation, billing, the lease's time.
  const stale = await lease();
  world.installed = false;
  await assert.rejects(
    stale.open("Worker two", () => {}),
    LaunchRefusal,
  );
  world.installed = true;
  const unpaid = await lease();
  billing.ready = false;
  await assert.rejects(
    unpaid.open("Worker two", () => {}),
    LaunchRefusal,
  );
  billing.ready = true;
  const token = service.preview(root).token!;
  await service.models(token, "sample");
  const expired = await service.delegate(root, { token, id: "sample", model: "steady-1", unverifiedModel: true }, Date.now() - 1);
  await assert.rejects(
    expired.open("Worker two", () => {}),
    LaunchRefusal,
  );
  // A leader whose authority ended is refused by its own check, also before any terminal.
  const revoked = await lease();
  await assert.rejects(
    revoked.open("Worker two", () => {
      throw new LaunchRefusal("no longer authorized");
    }),
    LaunchRefusal,
  );
  assert.equal(world.launches.length, 2, "the two that were opened above, and none of the refused ones");
});

test("listing models needs a current preview and billing, and a failed read can be retried", async () => {
  const { service, flags, preview } = modelFixture();
  await assert.rejects(service.models("absent", "sample"), /Reopen/);
  await assert.rejects(service.models(preview(), "other"), /Reopen/);
  flags.allowed = false;
  await assert.rejects(service.models(preview(), "sample"), /Provider Managed/);
  assert.equal(flags.reads, 0);
  flags.allowed = true;
  flags.fail = true;
  const token = preview();
  await assert.rejects(service.models(token, "sample"));
  await assert.rejects(service.open(preview(), "sample", "New", "fast-1"), LaunchRefusal);
  flags.fail = false;
  assert.equal((await service.models(token, "sample")).length, 2);
});

test("a model choice ends with the adapter or installation that offered it", async () => {
  const { service, flags, integrations, preview } = modelFixture();
  const refused = (e: unknown) => e instanceof LaunchRefusal;
  // Another installation: refused at launch, and the list isn't shown again.
  const token = preview();
  await service.models(token, "sample");
  flags.installed = false;
  await assert.rejects(service.models(token, "sample"), /Reopen/);
  flags.installed = true;
  await service.models(token, "sample");
  flags.installed = false;
  await assert.rejects(service.open(token, "sample", "New", "fast-1"), refused);
  // Default never depended on the list.
  await service.open(preview(), "sample", "New");
  flags.installed = true;
  assert.equal(flags.opened.length, 1);

  // Another adapter under the same id, between listing and launch, and while listing.
  const original = integrations.get("sample")!;
  const opened: unknown[] = [];
  const nativeStart = {
    note: "Replacement",
    unavailable: () => undefined,
    models: async () => ({ models: [{ id: "new", name: "New" }], current: () => true }),
    open: async (...args: unknown[]) => {
      opened.push(args[3]);
      return "thread";
    },
  };
  const get = integrations.get.bind(integrations);
  let replaced = false;
  integrations.get = (id) => (replaced && id === "sample" ? { ...original, workbench: { ...original.workbench, nativeStart } } : get(id));
  const held = preview();
  await service.models(held, "sample");
  replaced = true;
  await assert.rejects(service.open(held, "sample", "New", "fast-1"), refused);
  replaced = false;
  const during = preview();
  const listing = service.models(during, "sample");
  replaced = true;
  await assert.rejects(listing, /Reopen/);
  assert.deepEqual(await service.models(during, "sample"), [{ id: "new", name: "New" }]);
  await service.open(during, "sample", "New", "new");
  assert.deepEqual(opened, ["new"]);
  assert.equal(flags.opened.length, 1);
});

/** Answers each request from `reply`, as the client would. */
function scripted(reply: (message: any) => unknown) {
  const sent: any[] = [];
  const answers: unknown[] = [];
  const state = { closed: 0 };
  const process: JsonProcess = {
    send(m: any) {
      sent.push(m);
      const answer = reply(m);
      if (answer) answers.push(answer);
    },
    async next(want) {
      while (answers.length) {
        const m = answers.shift();
        if (want(m)) return m;
      }
      return null;
    },
    stderr: () => "",
    close() {
      state.closed++;
    },
  };
  return { process, sent, state };
}

test("Codex and Claude Code list their own models with control requests only", async () => {
  const codex = scripted((m) => {
    if (m.method === "initialize") return { id: m.id, result: {} };
    if (m.method !== "model/list") return;
    if (!m.params.cursor)
      return {
        id: m.id,
        result: {
          data: [
            { model: "one", displayName: "One", description: "First" },
            { model: "internal", displayName: "Internal", hidden: true },
          ],
          nextCursor: "next",
        },
      };
    return { id: m.id, result: { data: [{ model: "two", displayName: "Two" }], nextCursor: null } };
  });
  assert.deepEqual(await codexModels(codex.process), [
    { id: "one", name: "One", description: "First" },
    { id: "two", name: "Two", description: "" },
  ]);
  assert.deepEqual(
    codex.sent.map((m) => m.method),
    ["initialize", "initialized", "model/list", "model/list"],
  );
  // The name Codex records as a new thread's originator, which later recognizes the thread.
  assert.deepEqual(codex.sent[0].params, { clientInfo: { name: "agent_connector", title: "Agent Connector", version: "0.1.0" } });
  const reply = (models: unknown) =>
    scripted((m) => ({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { models } } }));
  const claude = reply([
    { value: "default", displayName: "Default" },
    { value: "sonnet", displayName: "Sonnet", description: "Everyday" },
    { value: "claude-nova-6[1m]", displayName: "Nova 6" }, // a family not known here
  ]);
  assert.deepEqual(await claudeModels(claude.process), [
    { id: "sonnet", name: "Sonnet", description: "Everyday" },
    { id: "claude-nova-6[1m]", name: "Nova 6", description: "" },
  ]);
  assert.deepEqual(
    claude.sent.map((m) => [m.type, m.request.subtype]),
    [["control_request", "initialize"]],
  );
  const silent = scripted(() => undefined);
  const malformed = reply("none");
  await assert.rejects(codexModels(silent.process), /model list/);
  await assert.rejects(claudeModels(malformed.process), /model list/);
  assert.deepEqual([codex.state.closed, claude.state.closed, silent.state.closed, malformed.state.closed], [1, 1, 1, 1]);
});

test("Codex confirms a chosen model is saved with the blank thread before reporting it", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-model-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "sessions"));
  const id = randomUUID();
  const path = join(root, "sessions", "rollout-" + id + ".jsonl");
  const meta = JSON.stringify({ type: "session_meta", payload: { id, cwd: root, originator: "agent_connector" } });
  const thread = { id, path, ephemeral: false, turns: [], name: "Test", cwd: root };
  const kept = { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false }, activePermissionProfile: null };
  const key = JSON.stringify(Object.values(kept));
  // As Codex 0.179.0 writes it for a read-only thread.
  const readOnly = {
    type: "managed",
    file_system: { type: "restricted", entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }] },
    network: "restricted",
  };
  const run = (started: string, saved: string, recheck = () => {}, now: object = kept, applied: object = {}) => {
    writeFileSync(path, meta);
    const server = scripted((m) => {
      if (!m.id) return;
      if (m.method === "thread/settings/update")
        writeFileSync(
          path,
          meta +
            "\n" +
            JSON.stringify({
              type: "event_msg",
              payload: {
                type: "thread_settings_applied",
                thread_settings: { model: saved, approval_policy: "on-request", approvals_reviewer: "user", permission_profile: readOnly, ...applied },
              },
            }),
        );
      return { id: m.id, result: m.method === "thread/start" ? { thread, model: started, ...now } : { thread } };
    });
    return { server, result: createCodexThread(server.process, root, root, "Test", recheck, "chosen", key) };
  };
  const good = run("chosen", "chosen");
  assert.equal(await good.result, id);
  // Saved only once the thread exists: earlier, Codex forgets it.
  assert.deepEqual(
    good.server.sent.map((m) => m.method),
    ["initialize", "initialized", "thread/start", "thread/name/set", "thread/settings/update", "thread/read"],
  );
  assert.deepEqual(good.server.sent[2].params, { cwd: root, model: "chosen" });
  assert.deepEqual(good.server.sent[4].params, { threadId: id, model: "chosen" });
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.equal(codexIntegration(db).workbench?.state?.(id, path, Date.now(), new Map(), "agent_connector"), "idle");
  const rerouted = run("other", "chosen");
  await assert.rejects(rerouted.result, /confirm/);
  assert.equal(rerouted.server.sent.length, 3);
  await assert.rejects(run("chosen", "other").result, /confirm/);
  // Settings that differ from the ones shown are refused before anything is saved, and safe to retry.
  for (const now of [
    { ...kept, approvalPolicy: "never" },
    { ...kept, sandbox: { type: "dangerFullAccess" } },
    { ...kept, approvalsReviewer: "auto_review" },
    { ...kept, sandbox: { type: "unknown" } },
  ]) {
    const moved = run("chosen", "chosen", () => {}, now);
    await assert.rejects(moved.result, (e) => e instanceof LaunchRefusal && /Nothing was created/.test(e.message));
    assert.equal(moved.server.sent.at(-1).method, "thread/start");
  }
  // Codex saving something else than it reported is never confirmed.
  for (const applied of [
    { approval_policy: "never" },
    { permission_profile: { type: "disabled" } },
    { active_permission_profile: { id: ":other" } },
    { permission_profile: undefined },
    { permission_profile: { type: "unknown" } },
    { approvals_reviewer: "auto_review" },
    { approvals_reviewer: undefined },
  ])
    await assert.rejects(run("chosen", "chosen", () => {}, kept, applied).result, (e) => !(e instanceof LaunchRefusal) && /confirm/.test((e as Error).message));
  // Permission withdrawn once the thread exists: no settings are written, and it isn't reported as safe to retry.
  let checks = 0;
  const withdrawn = run("chosen", "chosen", () => {
    if (++checks === 3) throw new LaunchRefusal("withdrawn");
  });
  await assert.rejects(withdrawn.result, (e) => !(e instanceof LaunchRefusal) && /confirm/.test((e as Error).message));
  assert.deepEqual(
    withdrawn.server.sent.map((m) => m.method),
    ["initialize", "initialized", "thread/start", "thread/name/set"],
  );
});

test("the Claude command line carries --model only when one was chosen, and listing turns hooks off itself", () => {
  const id = randomUUID();
  for (const [model, extra] of [
    [undefined, []],
    ["deep[1m]", ["--model", "deep[1m]"]],
  ] as const) {
    // Split by Windows itself: the exact string goes to a real process.
    const seen = spawnSync(process.execPath, ["-p", "JSON.stringify(process.argv.slice(1))", "--", claudeCommandLine(id, "Two words", model)], {
      argv0: "node",
      windowsVerbatimArguments: true,
      encoding: "utf8",
    });
    if (process.platform === "win32") assert.deepEqual(JSON.parse(seen.stdout), ["--session-id", id, "--name", "Two words", ...extra]);
  }
  assert.deepEqual(JSON.parse(claudeModelArguments[claudeModelArguments.indexOf("--settings") + 1]), { disableAllHooks: true });
});

test("two Claude terminals started together each get their own arguments", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-args-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const source = join(root, "args.cs");
  // A windowless program that records its arguments and stays open briefly, as a terminal would.
  writeFileSync(
    source,
    'class P{static void Main(string[] a){var d=System.AppDomain.CurrentDomain.BaseDirectory;System.IO.File.WriteAllLines(d+a[1]+".tmp",a);System.IO.File.Move(d+a[1]+".tmp",d+a[1]);System.Threading.Thread.Sleep(500);}}',
  );
  const exe = join(root, "args.exe");
  execFileSync(join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", "/target:winexe", "/out:" + exe, source]);
  const launch = async (model?: string) => {
    const id = randomUUID();
    const child = await startInteractive(root, exe, nativeEnvironment(), id, "Two words", () => {}, model);
    const exited = new Promise((done) => child.once("exit", done));
    let written: string | undefined;
    for (const until = Date.now() + 10000; written === undefined && Date.now() < until; await sleep(50)) {
      try {
        written = readFileSync(join(root, id), "utf8");
      } catch {}
    }
    assert.deepEqual(written?.trim().split(/\r?\n/), ["--session-id", id, "--name", "Two words", ...(model ? ["--model", model] : [])]);
    await exited;
  };
  await Promise.all([launch(), launch("deep[1m]")]);
});

test("reviewing a Codex model reads what a thread really keeps, saves nothing and refuses a model that changes it", {
  skip: process.platform !== "win32",
}, async () => {
  const root = realpathSync.native(tmpdir());
  const plain = { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false }, activePermissionProfile: null };
  const run = (usual: object, chosen: object = usual, recheck = () => {}) => {
    const server = scripted((m) => {
      if (!m.id) return;
      const thread = { ephemeral: true, cwd: root };
      return { id: m.id, result: m.method === "thread/start" ? { thread, model: m.params.model ?? "usual", ...(m.params.model ? chosen : usual) } : {} };
    });
    return { server, result: reviewCodexThread(server.process, root, "chosen", recheck) };
  };
  const safe = run(plain);
  assert.deepEqual((await safe.result).rows, [
    { label: "Approvals", value: "Codex asks when it needs more access (on-request)" },
    { label: "Approved by", value: "You (user)" },
    { label: "Files", value: "Read only (readOnly)" },
    { label: "Network", value: "Off" },
  ]);
  assert.deepEqual(
    safe.server.sent.map((m) => [m.method, m.params?.ephemeral]),
    [
      ["initialize", undefined],
      ["initialized", undefined],
      ["thread/start", true],
      ["thread/start", true],
    ],
  );
  const full = { ...plain, approvalPolicy: "never", sandbox: { type: "dangerFullAccess" } };
  assert.deepEqual((await run(full).result).rows, [
    { label: "Approvals", value: "Codex never asks (never)", caution: true },
    { label: "Approved by", value: "You (user)" },
    { label: "Files", value: "Full access to this computer, with no sandbox (dangerFullAccess)", caution: true },
    { label: "Network", value: "Allowed", caution: true },
  ]);
  await assert.rejects(run(plain, full).result, /different approval or sandbox/);
  await assert.rejects(run({ ...plain, sandbox: undefined }).result, /can't be shown in full/);
  // Permission withdrawn while the first thread starts: the project isn't opened a second time.
  let allowed = true;
  const during = scripted((m) => {
    if (!m.id) return;
    if (m.method === "thread/start") allowed = false;
    return { id: m.id, result: m.method === "thread/start" ? { thread: { ephemeral: true, cwd: root }, model: "usual", ...plain } : {} };
  });
  await assert.rejects(
    reviewCodexThread(during.process, root, "chosen", () => {
      if (!allowed) throw new LaunchRefusal("withdrawn");
    }),
    /withdrawn/,
  );
  assert.equal(during.sent.filter((m) => m.method === "thread/start").length, 1);
  // An unusable first answer also stops there.
  const unusable = run({ ...plain, sandbox: { type: "unknown", networkAccess: "unspecified" } }, plain);
  await assert.rejects(unusable.result, /can't be shown in full/);
  assert.equal(unusable.server.sent.filter((m) => m.method === "thread/start").length, 1);
  const refused = run(plain, plain, () => {
    throw new LaunchRefusal("withdrawn");
  });
  await assert.rejects(refused.result, /withdrawn/);
  assert.ok(!refused.server.sent.some((m) => m.method === "thread/start"));
});

test("a client that keeps settings opens only after the owner saw them for that model", async () => {
  const opened: unknown[][] = [];
  const flags = { allowed: true, key: "first" };
  const integrations = new Integrations().register({
    id: "sample",
    replies: { send: () => ({ error: "no prompt" }), status: () => undefined },
    workbench: {
      nativeStart: {
        note: "Native",
        unavailable: () => undefined,
        models: async () => ({ models: ["one", "two"].map((id) => ({ id, name: id })), current: () => true }),
        review: async (_root, model, recheck) => {
          recheck();
          return { rows: [{ label: "Files", value: model }], key: flags.key };
        },
        async open(...args) {
          args[2]();
          opened.push(args.slice(3));
          return "thread";
        },
      },
    },
  });
  const service = new NativeStarts(integrations, { providerReady: () => flags.allowed }, () => "root");
  const { options } = service.preview("project");
  assert.equal(options?.[0].review, true);
  const prepare = async () => {
    const token = service.preview("project").token!;
    await service.models(token, "sample");
    return token;
  };
  const refused = (e: unknown) => e instanceof LaunchRefusal && /Check the settings/.test(e.message);
  await assert.rejects(service.open(await prepare(), "sample", "New", "one"), refused);
  await assert.rejects(service.open(await prepare(), "sample", "New", "one", "guess"), refused);
  await assert.rejects(service.review(await prepare(), "sample", "other"), /wasn't offered/);
  // Shown for another model, or replaced by a later check.
  const other = await prepare();
  const shown = await service.review(other, "sample", "one");
  assert.deepEqual(shown.rows, [{ label: "Files", value: "one" }]);
  await assert.rejects(service.open(other, "sample", "New", "two", shown.id), refused);
  const twice = await prepare();
  const old = await service.review(twice, "sample", "one");
  await service.review(twice, "sample", "one");
  await assert.rejects(service.open(twice, "sample", "New", "one", old.id), refused);
  const denied = await prepare();
  flags.allowed = false;
  await assert.rejects(service.review(denied, "sample", "one"), /Provider Managed/);
  flags.allowed = true;
  assert.deepEqual(opened, []);
  const good = await prepare();
  const { id } = await service.review(good, "sample", "two");
  await service.open(good, "sample", "New", "two", id);
  // Default is asked nothing and told nothing.
  await service.open(service.preview("project").token!, "sample", "New");
  assert.deepEqual(opened, [["two", "first"], []]);
});
