// The logs a session can go on in: how each client's own discovery lists them for a look that has to be quick and sure
// (Agent.discover with sessions, src/files.ts), and what the engine makes of one that wasn't there before
// (Engine.allFound). What a completion does with it is in team-baselines.test.ts.
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { claude } from "../src/agents/claude.ts";
import { codex } from "../src/agents/codex.ts";
import { deepseek } from "../src/agents/deepseek.ts";
import { grok } from "../src/agents/grok.ts";
import type { Agent, Sink } from "../src/agents/types.ts";
import { config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";

const id = (n: number) => `0e000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [ONE, TWO] = [id(1), id(2)];

const folder = (t: TestContext) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-new-logs-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
};
const put = (path: string, text = "{}\n") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
/** Folders of which the listing fails, as when they may not be read, and every folder that was listed. */
function listing(t: TestContext) {
  const real = fs.readdirSync;
  const [barred, listed] = [new Set<string>(), new Set<string>()];
  fs.readdirSync = ((...args: Parameters<typeof real>) => {
    listed.add(String(args[0]));
    if (barred.has(String(args[0]))) throw Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" });
    return real(...args);
  }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  t.after(() => {
    fs.readdirSync = real;
    syncBuiltinESMExports();
  });
  return { barred, listed };
}

test("asked for some sessions, each client lists every file that can be theirs, no folder of another session, and says so when a folder can't be listed", (t) => {
  const root = folder(t);
  const { claudeHome, codexHome, grokHome, dshHome } = config;
  Object.assign(config, { claudeHome: root, codexHome: root, grokHome: root, dshHome: root });
  t.after(() => Object.assign(config, { claudeHome, codexHome, grokHome, dshHome }));
  const { barred, listed } = listing(t);
  const cwd = `C--work-${TWO}`; // a project's folder whose own name ends like a session's
  const clients: Array<{ agent: Agent; own: string[]; others: string[]; skipped: string[]; bars: string[] }> = [
    {
      agent: claude,
      own: [
        ["projects", cwd, `${ONE}.jsonl`],
        ["projects", "C--two", `${ONE}.jsonl`],
        ["projects", cwd, ONE, "subagents", "agent-1.jsonl"],
        ["projects", cwd, ONE, "subagents", "workflows", "wf_1", "agent-2.jsonl"],
        // Another's file beside them costs nothing more to list, and is listed: only its lines say whose they are.
        ["projects", cwd, `${TWO}.jsonl`],
      ].map((p) => join(...p)),
      others: [join("projects", cwd, TWO, "subagents", "agent-3.jsonl")],
      skipped: [join("projects", cwd, TWO)],
      bars: ["projects", join("projects", "C--two"), join("projects", cwd, ONE, "subagents")],
    },
    {
      agent: codex,
      own: [
        ["sessions", "2026", "12", "20", `rollout-2026-12-20T12-00-00-${ONE}.jsonl`],
        ["sessions", "2026", "12", "21", `rollout-2026-12-21T12-00-00-${ONE}.jsonl`],
        ["archived_sessions", `rollout-2026-12-19T12-00-00-${ONE}.jsonl`],
        ["sessions", "2026", "12", "21", `rollout-2026-12-21T12-00-00-${TWO}.jsonl`],
      ].map((p) => join(...p)),
      others: [],
      skipped: [],
      bars: ["sessions", join("sessions", "2026", "12", "21"), "archived_sessions"],
    },
    {
      agent: grok,
      own: [join("sessions", "C%3A%5Cone", ONE, "updates.jsonl"), join("sessions", "C%3A%5Ctwo", ONE, "updates.jsonl")],
      others: [join("sessions", "C%3A%5Cone", TWO, "updates.jsonl")],
      skipped: [join("sessions", "C%3A%5Cone", TWO)],
      bars: ["sessions", join("sessions", "C%3A%5Ctwo"), join("sessions", "C%3A%5Cone", ONE)],
    },
    {
      agent: deepseek,
      own: [join("sessions", "--C-one--", `session-${ONE}`, "session.v4.jsonl"), join("sessions", "--C-two--", ONE, "session.v3.jsonl.zst")],
      others: [join("sessions", "--C-one--", `session-${TWO}`, "session.v4.jsonl")],
      skipped: [join("sessions", "--C-one--", `session-${TWO}`)],
      bars: ["sessions", join("sessions", "--C-two--")],
    },
  ];
  for (const { agent, own, others, skipped, bars } of clients) {
    // A session's id as the client gives it, also where its log's header has the name of the folder.
    for (const asked of agent === deepseek ? [ONE, `session-${ONE}`] : [ONE, ONE.toUpperCase()]) {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const all = () =>
        agent
          .discover()
          .map((p) => relative(root, p))
          .sort();
      const of = () =>
        agent
          .discover(new Set([asked]))
          .map((p) => relative(root, p))
          .sort();
      assert.deepEqual([all(), of()], [[], []], `${agent.id}: a client with no folder has nothing, and that is known`);
      for (const path of [...own, ...others]) put(join(root, path));
      assert.deepEqual(all(), [...own, ...others].sort(), agent.id);
      listed.clear();
      assert.deepEqual(of(), [...own].sort(), agent.id);
      for (const path of skipped) assert.ok(!listed.has(join(root, path)), `${agent.id}: ${path} wasn't listed`);
      for (const bar of bars) {
        barred.add(join(root, bar));
        assert.throws(of, /EPERM/, `${agent.id}: ${bar}`);
        assert.ok(all().length < own.length + others.length, `${agent.id}: the engine's own pass goes on with the rest`);
        barred.clear();
      }
      for (const path of skipped) {
        barred.add(join(root, path));
        assert.deepEqual(of(), [...own].sort(), `${agent.id}: what is another session's holds nothing up`);
        barred.clear();
      }
    }
  }
});

test("a session has no log yet to be found only when every file that can be its own was read, and says whose it is", (t) => {
  const root = folder(t);
  const logs = join(root, "logs");
  mkdirSync(logs);
  const { barred } = listing(t);
  const agent = (name: string): Agent => ({
    id: name,
    name,
    discover: () => fs.readdirSync(join(logs, name)).map((f) => join(logs, name, f)),
    parseLine(value: any, line, sink: Sink) {
      if (value.fails) throw new Error("not now");
      if (value.session) sink.session({ sessionId: value.session, file: line.path });
    },
  });
  const db = openDb(":memory:");
  t.after(() => db.close());
  const engine = new Engine(db, [agent("one"), agent("two")]);
  t.mock.method(console, "error", () => {});
  const says = (session: string, more: object = {}) => `${JSON.stringify({ session, ...more })}\n`;
  const keys = [`one:${ONE}`, `one:${TWO}`, "two:x"];
  const found = () => engine.allFound([...keys, "elsewhere:x"]);
  const all = [...keys, "elsewhere:x"];
  const pass = () => (engine.discover(), engine.poll());
  put(join(logs, "one", `${ONE}.jsonl`), says(ONE));
  put(join(logs, "two", "x.jsonl"), says("x"));
  assert.deepEqual(found(), ["elsewhere:x"], "nothing was read. Where the engine reads no logs, it says nothing of them");
  pass();
  assert.deepEqual(found(), all);

  // A new file, whatever its name, is any session's of its client until it was read. Being registered isn't that.
  for (const name of ["notes.jsonl", `${TWO}.jsonl`, `${id(3)}.jsonl`]) {
    put(join(logs, "one", name), says(ONE));
    assert.deepEqual(found(), ["two:x", "elsewhere:x"], name);
    engine.discover();
    assert.deepEqual(found(), ["two:x", "elsewhere:x"], `${name}, registered`);
    engine.poll();
    assert.deepEqual(found(), all, `${name}, read`);
  }

  // One that says nothing, or can't be read, can stay like that: it holds back whom its name doesn't rule out.
  for (const text of ["", '{"session":', says(ONE, { fails: true })]) {
    for (const [name, holds] of [
      ["dark.jsonl", true],
      [`rollout-${TWO}.jsonl`, true],
      [`rollout-${id(4)}.jsonl`, false],
    ] as const) {
      const file = put(join(logs, "one", name), text);
      assert.deepEqual(found(), ["two:x", "elsewhere:x"], `${name}: ${text}`);
      pass();
      assert.deepEqual(found(), holds ? ["two:x", "elsewhere:x"] : all, `${name}: ${text}, read`);
      if (holds) {
        writeFileSync(file, says(ONE));
        appendFileSync(file, says(ONE));
        pass();
        assert.deepEqual(found(), all, `${name}: it says whose it is by now`);
      }
      rmSync(file);
      db.prepare("DELETE FROM files WHERE path = ?").run(file);
      db.prepare("DELETE FROM session_files WHERE path = ?").run(file);
    }
  }

  // A client's folder that can't be listed holds back its own sessions.
  barred.add(join(logs, "two"));
  assert.deepEqual(found(), [keys[0], keys[1], "elsewhere:x"]);
});
