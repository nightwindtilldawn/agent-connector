// Reads small hand-made transcripts and checks what lands in the ledger.
import "./empty-homes.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");

const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");
const { codex } = await import("../src/agents/codex.ts");

const jsonl = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

function fresh() {
  const db = openDb(":memory:");
  return { db, engine: new Engine(db, [claude, codex]) };
}

const S = "11111111-1111-1111-1111-111111111111";
const project = join(root, "claude", "projects", "C--work");
mkdirSync(join(project, S, "subagents"), { recursive: true });
const main = join(project, `${S}.jsonl`);

const assistant = (id: string, at: string, usage: object, model = "claude-opus-5-5") => ({
  type: "assistant",
  sessionId: S,
  cwd: "C:\\work",
  timestamp: at,
  message: { id, role: "assistant", model, content: [{ type: "text", text: "hi" }], usage },
});

writeFileSync(
  main,
  jsonl(
    { type: "user", sessionId: S, cwd: "C:\\work", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "fix the login bug please" } },
    // One response over two lines: the second has the full output count.
    assistant("msg_1", "2026-01-01T00:00:01Z", { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 }),
    assistant("msg_1", "2026-01-01T00:00:02Z", {
      input_tokens: 10,
      output_tokens: 40,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 50,
      output_tokens_details: { thinking_tokens: 15 },
    }),
    { type: "ai-title", sessionId: S, aiTitle: "Fix login bug" },
    // An API error line: no tokens, no model.
    assistant("err", "2026-01-01T00:00:03Z", { input_tokens: 0, output_tokens: 0 }, "<synthetic>"),
  ),
);
writeFileSync(
  join(project, S, "subagents", "agent-a1.jsonl"),
  jsonl({ ...assistant("msg_sub", "2026-01-01T00:00:04Z", { input_tokens: 1, output_tokens: 2 }), isSidechain: true }),
);

test("Claude: one call per message id, largest counts, subagents in the parent", () => {
  const { db, engine } = fresh();
  engine.discover();
  engine.poll();
  const events = db.prepare("SELECT key, session, output, reasoning, cache_read FROM events ORDER BY key").all() as any[];
  assert.deepEqual(
    events.map((e) => [e.key, e.session, e.output, e.reasoning, e.cache_read]),
    [
      ["claude:m:msg_1", `claude:${S}`, 40, 15, 100],
      ["claude:m:msg_sub", `claude:${S}`, 2, 0, 0],
    ],
  );
  const s = db.prepare("SELECT title, title_rank, cwd, file FROM sessions").get() as any;
  assert.equal(s.title, "Fix login bug");
  assert.equal(s.title_rank, 1);
  assert.equal(s.cwd, "C:\\work");
  assert.equal(s.file, main);
});

test("Claude: reading again or appending does not count twice", () => {
  const { db, engine } = fresh();
  engine.discover();
  engine.poll();
  engine.poll();
  appendFileSync(main, jsonl(assistant("msg_2", "2026-01-01T00:01:00Z", { input_tokens: 3, output_tokens: 7 })));
  engine.poll();
  const row = db.prepare("SELECT COUNT(*) AS n, SUM(output) AS out FROM events").get() as any;
  assert.equal(row.n, 3);
  assert.equal(row.out, 40 + 2 + 7);
});

test("Claude: a half-written line waits for its end", () => {
  const { db, engine } = fresh();
  engine.discover();
  engine.poll();
  const line = JSON.stringify(assistant("msg_3", "2026-01-01T00:02:00Z", { input_tokens: 1, output_tokens: 1 }));
  appendFileSync(main, line.slice(0, 30));
  engine.poll();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE key = 'claude:m:msg_3'").get() as any).n, 0);
  appendFileSync(main, line.slice(30) + "\n");
  engine.poll();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE key = 'claude:m:msg_3'").get() as any).n, 1);
});

test("Codex: calls are the difference between running totals; forked history is skipped", () => {
  const dir = join(root, "codex", "sessions", "2026", "01", "02");
  mkdirSync(dir, { recursive: true });
  const C = "22222222-2222-2222-2222-222222222222";
  const count = (at: string, input: number, cached: number, output: number, reasoning: number) => ({
    type: "event_msg",
    timestamp: at,
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning } },
    },
  });
  writeFileSync(
    join(dir, `rollout-2026-01-02T00-00-00-${C}.jsonl`),
    jsonl(
      {
        type: "session_meta",
        timestamp: "2026-01-02T00:00:00Z",
        payload: { id: C, timestamp: "2026-01-02T00:00:00Z", cwd: "C:\\app", originator: "codex_cli_rs" },
      },
      // Copied from the parent session (older than this one): counted there, not here.
      count("2026-01-01T00:00:00Z", 1000, 800, 100, 20),
      { type: "turn_context", timestamp: "2026-01-02T00:00:01Z", payload: { model: "gpt-5.5-codex" } },
      { type: "event_msg", timestamp: "2026-01-02T00:00:01Z", payload: { type: "user_message", message: "add a settings page" } },
      count("2026-01-02T00:00:02Z", 1500, 1100, 160, 30),
      count("2026-01-02T00:00:03Z", 1500, 1100, 160, 30), // repeated total: no call
    ),
  );
  const { db, engine } = fresh();
  engine.discover();
  engine.poll();
  const events = db.prepare("SELECT * FROM events WHERE agent = 'codex'").all() as any[];
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].model, events[0].input, events[0].cache_read, events[0].output, events[0].reasoning], ["gpt-5.5-codex", 200, 300, 60, 10]);
  const s = db.prepare("SELECT title, cwd FROM sessions WHERE agent = 'codex'").get() as any;
  assert.equal(s.title, "add a settings page");
  assert.equal(s.cwd, "C:\\app");
});

test("Claude and Codex: a model never seen before is counted under its own name, and a missing one as Unknown", () => {
  const events = (lines: object[], file: string) => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, jsonl(...lines));
    const { db, engine } = fresh();
    engine.discover();
    engine.poll();
    const rows = db.prepare("SELECT model FROM events ORDER BY at").all() as { model: string }[];
    rmSync(file);
    return rows.map((r) => r.model);
  };
  const known = events([], join(project, "empty.jsonl"));
  const usage = { input_tokens: 1, output_tokens: 1 };
  const claudeLines = ["claude-nova-6-20280101", undefined].map((model, i) => {
    const line = assistant(`new-${i}`, `2027-01-01T00:00:0${i}Z`, usage);
    return { ...line, sessionId: "33333333-3333-3333-3333-333333333333", message: { ...line.message, model } };
  });
  assert.deepEqual(events(claudeLines, join(project, "33333333-3333-3333-3333-333333333333.jsonl")).slice(known.length), ["claude-nova-6-20280101", "Unknown"]);

  const id = "44444444-4444-4444-4444-444444444444";
  const count = (n: number) => ({
    type: "event_msg",
    timestamp: `2027-01-02T00:00:0${n}Z`,
    payload: {
      type: "token_count",
      info: { total_token_usage: { input_tokens: n * 10, cached_input_tokens: 0, output_tokens: n, reasoning_output_tokens: 0 } },
    },
  });
  const codexLines = [
    { type: "session_meta", timestamp: "2027-01-02T00:00:00Z", payload: { id, timestamp: "2027-01-02T00:00:00Z", cwd: "C:\\app", cli_version: "99.0.0" } },
    count(1), // no model named yet
    { type: "turn_context", timestamp: "2027-01-02T00:00:01Z", payload: { model: "gpt-9-nova", effort: "extreme" } },
    count(2),
  ];
  const file = join(root, "codex", "sessions", "2027", "01", "02", `rollout-2027-01-02T00-00-00-${id}.jsonl`);
  assert.deepEqual(events(codexLines, file).slice(known.length), ["Unknown", "gpt-9-nova"]);
});

test("Claude and Codex keep the full text of long conversation messages", () => {
  const text = `${"A long review.\n".repeat(350)}Final recommendation.`;
  for (const role of ["user", "assistant"] as const) {
    const claudeParts = { type: role, message: { role, content: [{ type: "text", text }] } };
    const claudeString = { type: role, message: { role, content: text } };
    const codexMessage = {
      type: "response_item",
      payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
    };
    assert.equal(claude.items?.(claudeParts, 0)[0]?.text, text);
    assert.equal(claude.items?.(claudeString, 0)[0]?.text, text);
    assert.equal(codex.items?.(codexMessage, 0)[0]?.text, text);
  }
});

test("Codex: a thread archived in Codex leaves the list, and its tokens still count", async () => {
  const { listSessions, summary } = await import("../src/queries.ts");
  const { renameSync } = await import("node:fs");
  const live = join(root, "codex", "sessions", "2026", "01", "03");
  const archived = join(root, "codex", "archived_sessions");
  mkdirSync(live, { recursive: true });
  mkdirSync(archived, { recursive: true });
  const A = "33333333-3333-3333-3333-333333333333";
  const name = `rollout-2026-01-03T00-00-00-${A}.jsonl`;
  writeFileSync(
    join(live, name),
    jsonl(
      { type: "session_meta", timestamp: "2026-01-03T00:00:00Z", payload: { id: A, timestamp: "2026-01-03T00:00:00Z", cwd: "C:app" } },
      { type: "turn_context", timestamp: "2026-01-03T00:00:01Z", payload: { model: "gpt-5.5-codex" } },
      { type: "event_msg", timestamp: "2026-01-03T00:00:01Z", payload: { type: "user_message", message: "tidy the readme" } },
      {
        type: "event_msg",
        timestamp: "2026-01-03T00:00:02Z",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 70, reasoning_output_tokens: 0 } },
        },
      },
    ),
  );
  const { db, engine } = fresh();
  engine.discover();
  engine.poll();
  const integrations = workbenchIntegrations(db);
  const shown = () => listSessions(db, integrations, new Map(), new Set()).some((s) => s.sessionId === A);
  const counted = () => summary(db, 0).byAgent.find((a) => a.agent === "codex")?.total ?? 0;
  assert.equal(shown(), true);
  const before = counted();
  assert.ok(before >= 570);

  // Archiving in Codex moves the rollout, name unchanged.
  renameSync(join(live, name), join(archived, name));
  engine.discover();
  engine.poll();
  assert.equal(shown(), false);
  assert.equal(counted(), before, "the move neither drops nor doubles its tokens");
});

test("a Claude process supplies a missing title only for its own session in lists and links", async (t) => {
  const { listSessions } = await import("../src/queries.ts");
  const { Integrations } = await import("../src/messaging/integration.ts");
  const db = openDb(":memory:");
  t.after(() => db.close());
  const add = db.prepare("INSERT INTO sessions (key, agent, session_id, title, updated_at) VALUES (?, ?, ?, ?, 1)");
  add.run("claude:same", "claude", "same", null);
  add.run("codex:same", "codex", "same", null);
  add.run("deepseek:same", "deepseek", "same", "Stored");
  add.run("claude:gone", "claude", "gone", null);
  const live = new Map([["same", { sessionId: "same", pid: 1, name: "Process", status: "running" as const }]]);
  const read = (key?: string) => listSessions(db, new Integrations(), live, new Set(), key ? 1 : 10, new Set(), key);
  const expected = { "claude:same": "Process", "codex:same": null, "deepseek:same": "Stored", "claude:gone": null };
  assert.deepEqual(Object.fromEntries(read().map((s) => [s.key, s.title])), expected);
  for (const [key, title] of Object.entries(expected)) assert.equal(read(key)[0].title, title);
  db.exec("UPDATE sessions SET title = 'Named' WHERE key = 'claude:same'");
  assert.equal(read("claude:same")[0].title, "Named");
});

test("a page of sessions is the newest ones, by key when two are as new, each with its own totals and model", async () => {
  const { listSessions } = await import("../src/queries.ts");
  const { Integrations } = await import("../src/messaging/integration.ts");
  const { db } = fresh();
  const session = db.prepare("INSERT INTO sessions (key, agent, session_id, updated_at) VALUES (?, ?, ?, ?)");
  for (const [id, at] of [
    ["d", 1000],
    ["b", 2000],
    ["c", 2000],
    ["a", 2000],
    ["never", null],
    ["newest", 3000],
  ] as const)
    session.run(`alpha:${id}`, "alpha", id, at);
  const event = db.prepare(
    "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, ?, ?, ?, 1, 1, ?, 0, 0, 0)",
  );
  const calls = [
    ["alpha:a", "two", 5],
    ["alpha:a", "one", 3],
    ["alpha:a", "one", 2], // as much as "two": the first by name
    ["alpha:b", "Unknown", 9],
    ["alpha:d", "one", 4],
    ["alpha:d", "two", 7],
    ["desk:old", "one", 6],
    ["desk:old", "two", 8],
  ] as const;
  for (const [i, [key, model, output]] of calls.entries()) event.run(`e${i}`, key, key.split(":")[0], model, output);
  const integrations = new Integrations();
  const list = (limit?: number, key?: string) => listSessions(db, integrations, new Map(), new Set(), limit, new Set(), key);
  const shown = (rows: ReturnType<typeof list>) => rows.map((s) => [s.sessionId, s.model, s.tokens.output, s.tokens.calls]);
  const all = [
    ["newest", null, 0, 0],
    ["a", "one", 10, 3],
    ["b", null, 9, 1],
    ["c", null, 0, 0],
    ["d", "two", 11, 2],
  ];
  for (const limit of [0, 1, 2, 3, 4, 5, 6]) assert.deepEqual(shown(list(limit)), all.slice(0, limit), `a page of ${limit}`);
  assert.deepEqual(shown(list()), all);
  assert.deepEqual(shown(list(1, "alpha:d")), [["d", "two", 11, 2]], "a link to a session past the page");
  assert.deepEqual(list(1, "alpha:never"), []);

  // An agent that lists its own sessions takes their usage from the ledger, on the page or not.
  const listed = (sessionId: string, updatedAt: number) => ({ ...list(1)[0], key: `desk:${sessionId}`, agent: "desk", sessionId, updatedAt, model: "its own" });
  const own = [listed("old", 500), listed("unused", 4000)];
  integrations.register({ id: "desk", workbench: { ledgerUsage: true, list: (_limit, id) => own.filter((s) => id === undefined || s.sessionId === id) } });
  assert.deepEqual(shown(list(1)), [["unused", "its own", 0, 0]]);
  assert.deepEqual(shown(list()), [["unused", "its own", 0, 0], ...all, ["old", "two", 14, 2]]);
  assert.deepEqual(shown(list(1, "desk:old")), [["old", "two", 14, 2]]);
});
