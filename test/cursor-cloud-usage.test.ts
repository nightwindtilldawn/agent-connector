import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { agentUsage } from "../src/agent-usage.ts";
import { REQUESTS_PER_PASS, cursorCloudUsage } from "../src/agents/cursor-cloud-usage.ts";
import {
  BACKFILL_MS,
  cloudUsageReader,
  PASS_MS,
  recordCloudAgent,
  type CloudAgent,
  type CloudPass,
  type KnownAgent,
  type KnownAgents,
} from "../src/cloud-usage.ts";
import { openDb } from "../src/db.ts";
import { summary } from "../src/queries.ts";
import { stats } from "../src/stats.ts";
import { cloudMissing, cloudSummary } from "../web/src/agent-usage.ts";
import { agentId, cursorCloud, type FakeAgent, KEY, runId, usage, ZERO } from "./fixtures/cursor-cloud.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2027, 0, 2, 15);
const edges = [NOW - 40 * 24 * HOUR, NOW + 24 * HOUR];

function setup(t: TestContext, agents: FakeAgent[], options?: { page?: number }) {
  const db = openDb(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "ac-cloud-"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const keyFile = join(dir, "key");
  const stateFile = join(dir, "state.json");
  const api = cursorCloud(agents, options);
  const clock = { now: NOW, changes: 0, reads: 0, key: KEY as string | null };
  const start = () =>
    cloudUsageReader({
      db,
      source: cursorCloudUsage,
      stateFile,
      keyFile,
      now: () => clock.now,
      changed: () => clock.changes++,
      read: async (known: KnownAgents): Promise<CloudPass> => {
        clock.reads++;
        if (clock.key === null) return { listed: null, unknown: 0, agents: [], more: false, problem: "off" };
        return cursorCloudUsage.read({ key: clock.key, known, now: clock.now, fetch: api.send });
      },
    });
  const saveKey = (key: string | null = KEY) => {
    clock.key = key;
    writeFileSync(keyFile, "sealed");
    utimesSync(keyFile, new Date(clock.now), new Date(clock.now + ++stamp));
  };
  let stamp = 0;
  const rows = () => db.prepare("SELECT key, session, agent, model, at, input, output, cache_read, cache_write FROM events ORDER BY key").all();
  const tokens = () => agentUsage(db, edges, false).models.reduce((n, m) => n + m.input + m.output, 0);
  return { db, api, clock, start, saveKey, rows, tokens, stateFile };
}

const finished = (n: number, tokens: FakeAgent["runs"][0]["tokens"], at = NOW - 48 * HOUR, more = {}) => ({
  id: runId(n),
  status: "FINISHED",
  createdAt: at,
  updatedAt: at + HOUR,
  tokens,
  ...more,
});

test("completed cloud runs appear under Cursor in every usage report, one row per run with its own time", async (t) => {
  const first = NOW - 72 * HOUR;
  const second = NOW - 48 * HOUR;
  const s = setup(t, [
    {
      id: agentId(1),
      updatedAt: second + HOUR,
      runs: [finished(1, [6160, 1660, 11100, 21300], first), finished(2, [40320, 9450, 7100, 91300], second)],
    },
  ]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();

  const rows = s.rows().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    {
      key: `cursor-cloud:${agentId(1)}:${runId(1)}`,
      session: `cursor-cloud:${agentId(1)}`,
      agent: "grok-acp",
      model: "Unknown",
      at: first,
      input: 6160,
      output: 1660,
      cache_read: 21300,
      cache_write: 11100,
    },
    {
      key: `cursor-cloud:${agentId(1)}:${runId(2)}`,
      session: `cursor-cloud:${agentId(1)}`,
      agent: "grok-acp",
      model: "Unknown",
      at: second,
      input: 40320,
      output: 9450,
      cache_read: 91300,
      cache_write: 7100,
    },
  ]);
  const expected = 40220 + 148170;
  assert.equal(s.tokens(), expected);
  const [model] = agentUsage(s.db, edges, false).models;
  assert.deepEqual([model.agent, model.origin, model.requests], ["grok-acp", "cursor-cloud", null]);
  assert.ok(JSON.stringify(stats(s.db, edges)).includes("grok-acp"));
  assert.ok(JSON.stringify(summary(s.db, first)).includes("grok-acp"));
  const view = reader.view();
  assert.deepEqual([view.state, view.agents, view.measured, view.waiting, view.missing], ["ready", 1, 2, 0, 0]);
  assert.match(cloudSummary(view), /^2 runs measured · Last read /);
  assert.equal(s.clock.changes, 1);
  // No title, key or text is kept.
  assert.doesNotMatch(readFileSync(s.stateFile, "utf8") + JSON.stringify(s.rows()), /Synthetic title|synthetic-cursor/);
});

test("reading again, after a restart or with lost state, never counts a run twice", async (t) => {
  const s = setup(t, [{ id: agentId(1), updatedAt: NOW - HOUR, runs: [finished(1, [1000, 200, 30, 4000], NOW - 2 * HOUR)] }]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  for (let i = 0; i < 20; i++) {
    s.clock.now += PASS_MS;
    await reader.tick();
  }
  assert.equal(s.tokens(), 5230);
  await s.start().tick();
  rmSync(s.stateFile);
  await s.start().tick();
  assert.equal(s.tokens(), 5230);
  assert.equal(s.rows().length, 1);
});

test("a run's count is replaced while it grows, and a new run is picked up by the next pass", async (t) => {
  const run = { id: runId(1), status: "RUNNING", createdAt: NOW - HOUR, tokens: [100, 20, 0, 0] as [number, number, number, number] };
  const agent: FakeAgent = { id: agentId(1), status: "ACTIVE", updatedAt: NOW, runs: [run] };
  const s = setup(t, [agent]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.equal(s.tokens(), 120);
  run.tokens = [50_000, 8_000, 1_000, 90_000];
  run.status = "FINISHED";
  agent.status = "IDLE";
  agent.updatedAt = NOW + PASS_MS;
  agent.runs.push({ id: runId(2), status: "RUNNING", createdAt: NOW + PASS_MS });
  await reader.tick();
  assert.equal(s.tokens(), 120, "not before it is due");
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.equal(s.tokens(), 149_000);
  assert.deepEqual([reader.view().measured, reader.view().waiting], [1, 1]);
});

test("zeros for a run the provider metered are missing, never an actual zero, and fill in once the provider has them", async (t) => {
  const at = NOW - 48 * HOUR;
  const agent: FakeAgent = {
    id: agentId(1),
    updatedAt: at,
    runs: [
      finished(1, ZERO, at, { metered: true }),
      finished(2, ZERO, at, { metered: false }),
      { id: runId(3), status: "ERROR", createdAt: at, metered: true },
      { id: runId(4), status: "CANCELLED", createdAt: at },
    ],
  };
  // Of its own, so that a run still going isn't why the agent above is read again.
  const going: FakeAgent = { id: agentId(2), updatedAt: at, runs: [{ id: runId(5), status: "RUNNING", createdAt: at }] };
  const s = setup(t, [agent, going]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.deepEqual(s.rows(), []);
  const view = reader.view();
  assert.deepEqual([view.state, view.measured, view.waiting, view.missing], ["ready", 0, 1, 3]);
  assert.equal(cloudMissing(view, "Cursor"), "Cursor gives no usable token count for 3 cloud runs. Totals leave them out.");
  assert.equal(cloudMissing({ ...view, missing: 0 }, "Cursor"), null);

  // Corrected later without the agent changing. An old agent isn't asked about on every pass.
  agent.runs[0].tokens = [70_000, 5_000, 0, 60_000];
  const asked = s.api.requests.length;
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.deepEqual(
    s.api.requests.slice(asked).map((r) => r.path),
    ["/v1/agents?limit=100"],
  );
  s.clock.now += 6 * HOUR;
  await reader.tick();
  assert.equal(s.tokens(), 135_000);
  assert.deepEqual([reader.view().measured, reader.view().missing], [1, 2]);
});

test("a run that just ended may still get its count", async (t) => {
  const s = setup(t, [{ id: agentId(1), updatedAt: NOW, runs: [finished(1, undefined, NOW - HOUR, { updatedAt: NOW - 60_000 })] }]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.deepEqual([reader.view().waiting, reader.view().missing], [1, 0]);
  s.clock.now += HOUR;
  await reader.tick();
  assert.deepEqual([reader.view().waiting, reader.view().missing], [0, 1]);
});

test("a count already recorded survives the provider going back to zeros, and runs after it still count", async (t) => {
  const agent: FakeAgent = { id: agentId(1), updatedAt: NOW - HOUR, runs: [finished(1, [900, 100, 0, 0], NOW - 3 * HOUR)] };
  const s = setup(t, [agent]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  agent.runs[0].tokens = ZERO;
  agent.runs[0].metered = true;
  agent.runs.push(finished(2, [50, 5, 0, 0], NOW - 2 * HOUR));
  agent.updatedAt = NOW;
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.equal(s.tokens(), 1055);
  assert.equal(reader.view().measured, 2);
});

test("a run that lost its count doesn't hold back the others", async (t) => {
  const going = { id: runId(2), status: "RUNNING", createdAt: NOW - HOUR, tokens: [100, 10, 0, 0] as FakeAgent["runs"][0]["tokens"] };
  const agent: FakeAgent = { id: agentId(1), updatedAt: NOW - HOUR, runs: [finished(1, [60_000, 10, 0, 0], NOW - 3 * HOUR), going] };
  const s = setup(t, [agent]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.deepEqual([s.tokens(), reader.view().measured, reader.view().waiting], [60_120, 1, 1]);
  Object.assign(agent.runs[0], { tokens: ZERO, metered: true });
  Object.assign(going, { status: "FINISHED", tokens: [10_000, 10, 0, 0] });
  agent.updatedAt = NOW;
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.equal(s.tokens(), 70_020);
  assert.deepEqual([reader.view().measured, reader.view().waiting, reader.view().missing], [2, 0, 0]);
});

test("a count read while a run went on isn't its whole count: without the final one it is missing", async (t) => {
  for (const [status, metered] of [
    ["FINISHED", true],
    ["CANCELLED", false],
  ] as const) {
    const run = {
      id: runId(1),
      status: "RUNNING",
      createdAt: NOW - 3 * HOUR,
      updatedAt: NOW - 2 * HOUR,
      tokens: [100, 10, 0, 0] as [number, number, number, number],
    };
    const agent: FakeAgent = { id: agentId(1), updatedAt: NOW - 2 * HOUR, runs: [run] };
    const s = setup(t, [agent]);
    s.saveKey();
    await s.start().tick();
    Object.assign(run, { status, tokens: ZERO, metered });
    agent.updatedAt = NOW;
    s.clock.now += PASS_MS;
    // Also by an engine started since.
    const reader = s.start();
    await reader.tick();
    assert.deepEqual([s.tokens(), reader.view().measured, reader.view().missing], [110, 0, 1], status);
    // It is asked for again, and can still come.
    run.tokens = [9000, 90, 0, 0];
    s.clock.now += HOUR;
    await reader.tick();
    assert.deepEqual([s.tokens(), reader.view().measured, reader.view().missing], [9090, 1, 0], status);
  }
});

test("with nothing remembered of an earlier reading, a count the provider no longer gives stays and isn't called whole", async (t) => {
  const agent: FakeAgent = { id: agentId(1), updatedAt: NOW - 48 * HOUR, runs: [finished(1, [900, 100, 0, 0])] };
  const s = setup(t, [agent]);
  s.saveKey();
  await s.start().tick();
  rmSync(s.stateFile);
  Object.assign(agent.runs[0], { tokens: ZERO, metered: true });
  const reader = s.start();
  await reader.tick();
  assert.deepEqual([s.tokens(), reader.view().measured, reader.view().missing], [1000, 0, 1]);
});

test("usage outside the runs only shrinks by what the runs gained while counts are left out", (t) => {
  const { db } = setup(t, []);
  const counts = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });
  let known: KnownAgent | undefined;
  /** The runs' counts, null for one left out, and the agent's total. Returns the ledger's: each run, then the rest. */
  const read = (runs: (number | null)[], total: number | undefined) => {
    const agent: CloudAgent = {
      id: agentId(1),
      stamp: "s",
      updatedAt: NOW,
      runs: runs.map((n, i) => ({ id: runId(i + 1), at: NOW, ...(n === null ? { state: "missing" } : { state: "measured", counts: counts(n) }) })),
      ...(total === undefined ? {} : { total: counts(total) }),
    };
    ({ known } = recordCloudAgent(db, cursorCloudUsage, agent, NOW, known));
    return db
      .prepare("SELECT input FROM events ORDER BY key")
      .all()
      .map((r) => r.input);
  };
  // "rest" sorts before "run-".
  assert.deepEqual(read([600, 50], 1650), [1000, 600, 50]);
  assert.deepEqual(read([null, 50], 50), [1000, 600, 50], "the total lost as much as the run");
  assert.deepEqual(read([null, 350], 350), [700, 600, 350], "what the other run gained may have been outside");
  assert.deepEqual(read([null, 200], 200), [700, 600, 350], "the other run may have lost parts too");
  assert.deepEqual(read([600, 350], undefined), [700, 600, 350], "no total at all");
  assert.deepEqual(read([null, 350], 2000), [1050, 600, 350], "a total that covers everything is believed");
  assert.deepEqual(read([600, 300], 900), [600, 300], "given whole again, the provider's own correction counts");
  assert.equal(known?.measured, 2);
});

test("counts that don't add up, or aren't counts, are missing", async (t) => {
  const bad = [
    { ...usage([10, 5, 0, 0]), totalTokens: 99 },
    { ...usage([10, 5, 0, 0]), inputTokens: -10, totalTokens: -5 },
    { ...usage([10, 5, 0, 0]), outputTokens: "5" },
    { ...usage([10, 5, 0, 0]), cacheReadTokens: 0.5, totalTokens: 15.5 },
    {},
    null,
  ];
  const s = setup(t, [
    { id: agentId(1), updatedAt: NOW - 48 * HOUR, runs: bad.map((raw, i) => finished(i + 1, undefined, undefined, { raw, metered: true })) },
  ]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.deepEqual(s.rows(), []);
  assert.equal(reader.view().missing, bad.length);
});

test("subagents and side chats are counted in the run they belong to, and never twice", async (t) => {
  const agent: FakeAgent = {
    id: agentId(1),
    updatedAt: NOW - 30 * HOUR,
    runs: [finished(1, [100, 10, 0, 0], NOW - 72 * HOUR, { side: [5000, 500, 0, 0] }), finished(2, [200, 20, 0, 0])],
  };
  const s = setup(t, [agent]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.deepEqual(
    s.rows().map((r) => Number(r.input) + Number(r.output)),
    [5610, 220],
  );
  assert.equal(s.tokens(), 5830);
});

test("with too many runs to ask for one by one, usage outside them is one row that the runs can later replace", async (t) => {
  const agent: FakeAgent = {
    id: agentId(1),
    updatedAt: NOW - 30 * HOUR,
    runs: Array.from({ length: 51 }, (_, i) => finished(i + 1, [10, 1, 0, 0], NOW - (100 - i) * HOUR, i ? {} : { side: [700, 70, 0, 0] })),
  };
  const s = setup(t, [agent]);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.equal(s.tokens(), 51 * 11 + 770);
  assert.equal(s.rows().filter((r) => String(r.key).endsWith(":rest")).length, 1);
  assert.equal(reader.view().measured, 51);
  agent.runs.shift();
  agent.updatedAt += 1;
  // The provider forgot a run: what was recorded stays whole, and nothing is added to it twice.
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.equal(s.tokens(), 51 * 11 + 770);
});

test("older agents are backfilled over several passes, every page of them, newest first", async (t) => {
  const count = 135;
  const agents = Array.from({ length: count }, (_, i) => ({
    id: agentId(i + 1),
    updatedAt: NOW - (30 + i) * HOUR,
    runs: [finished(i + 1, [100, 0, 0, 0], NOW - (31 + i) * HOUR)],
  }));
  const s = setup(t, agents, { page: 50 });
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  // Three pages of the list, then two requests for each agent, until the pass has made enough.
  const first = s.rows().length;
  assert.equal(first, Math.ceil((REQUESTS_PER_PASS - 3) / 2));
  assert.ok(s.api.requests.length <= REQUESTS_PER_PASS + 1);
  assert.ok(s.rows().every((r) => Number(String(r.key).slice(-12)) <= first));
  assert.equal(reader.view().state, "reading");
  s.clock.now += BACKFILL_MS;
  await reader.tick();
  s.clock.now += BACKFILL_MS;
  await reader.tick();
  assert.equal(s.rows().length, count);
  assert.equal(reader.view().state, "ready");
  // Nothing changed: one look at the list, and no agent is read again.
  const before = s.api.requests.length;
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.ok(s.api.requests.slice(before).every((r) => r.path.startsWith("/v1/agents?")));
});

test("only GET, only one host, no redirects, and never the key in an address", async (t) => {
  const s = setup(t, [{ id: agentId(1), updatedAt: NOW, runs: [finished(1, [1, 1, 1, 1], NOW - HOUR, { side: [5, 5, 5, 5] })] }]);
  s.saveKey();
  await s.start().tick();
  assert.ok(s.api.requests.length >= 4);
  for (const r of s.api.requests) {
    assert.equal(r.method, "GET");
    assert.equal(r.redirect, "error");
    assert.equal(r.authorization, "Bearer " + KEY);
    assert.ok(!r.path.includes(KEY));
    assert.match(r.path, /^\/v1\/agents(\?|\/bc-[0-9a-f-]+\/(runs|usage)(\?|$))/);
  }
});

test("without a key nothing is read, and a refused or removed key isn't tried again until it changes", async (t) => {
  const s = setup(t, [{ id: agentId(1), updatedAt: NOW, runs: [finished(1, [10, 0, 0, 0], NOW - HOUR)] }]);
  const reader = s.start();
  await reader.tick();
  assert.deepEqual([s.clock.reads, reader.view().state, cloudSummary(reader.view())], [0, "off", "Not connected"]);
  s.saveKey("another-key-entirely");
  await reader.tick();
  s.clock.now += 24 * HOUR;
  await reader.tick();
  assert.deepEqual([s.clock.reads, reader.view().state], [1, "refused"]);
  s.saveKey();
  await reader.tick();
  assert.deepEqual([reader.view().state, s.tokens()], ["ready", 10]);
  s.saveKey(null);
  await reader.tick();
  s.clock.now += 24 * HOUR;
  await reader.tick();
  assert.deepEqual([s.clock.reads, reader.view().state, s.tokens()], [3, "off", 10], "recorded usage stays");
});

test("a key with no right to the list is refused, and a rate limit waits as long as it is told", async (t) => {
  const s = setup(t, [{ id: agentId(1), updatedAt: NOW, runs: [finished(1, [10, 0, 0, 0], NOW - HOUR)] }]);
  s.api.failures.push({ path: /^\/v1\/agents\?/, status: 429, headers: { "retry-after": "1800" }, times: 1 });
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.equal(reader.view().state, "reading");
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.equal(s.clock.reads, 1);
  s.clock.now += 1800_000;
  await reader.tick();
  assert.deepEqual([reader.view().state, s.tokens()], ["ready", 10]);
  s.api.failures.push({ path: /^\/v1\/agents\?/, status: 403, times: 1 });
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.equal(reader.view().state, "refused");
});

test("one unreadable agent doesn't stop the others, and is asked for again later", async (t) => {
  // Old agents: without a failure, none of them would be read twice.
  const agents = [1, 2, 3].map((n) => ({ id: agentId(n), updatedAt: NOW - (30 + n) * HOUR, runs: [finished(n, [100, 0, 0, 0], NOW - 40 * HOUR)] }));
  for (const status of [403, 404, 500]) {
    const s = setup(t, agents);
    s.api.failures.push({ path: new RegExp(agentId(1) + "/usage"), status, times: 1 });
    s.saveKey();
    const reader = s.start();
    await reader.tick();
    assert.deepEqual([reader.view().state, s.tokens(), reader.view().missing], ["ready", 200, 1], String(status));
    const asked = s.api.requests.length;
    s.clock.now += PASS_MS;
    await reader.tick();
    assert.equal(s.api.requests.length, asked + 1, "not on every pass");
    s.clock.now += HOUR;
    await reader.tick();
    assert.deepEqual([reader.view().state, s.tokens(), reader.view().missing], ["ready", 300, 0], String(status));
  }
});

test("when agent after agent fails the pass ends, keeps what was read, and the agents behind get their turn", async (t) => {
  const agents = [1, 2, 3, 4, 5, 6].map((n) => ({
    id: agentId(n),
    updatedAt: NOW - (30 + n) * HOUR,
    runs: [finished(n, [100, 0, 0, 0], NOW - 40 * HOUR)],
  }));
  const s = setup(t, agents);
  // 2, 3 and 4 never answer.
  for (const n of [2, 3, 4]) s.api.failures.push({ path: new RegExp(agentId(n) + "/usage"), status: 500, times: 99 });
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.deepEqual([reader.view().state, s.tokens()], ["failed", 100]);
  assert.match(cloudSummary(reader.view()), /^Couldn’t be read · Last read /);
  assert.ok(!s.api.requests.some((r) => r.path.includes(agentId(5))));
  s.clock.now += PASS_MS;
  await reader.tick();
  assert.deepEqual([reader.view().state, s.tokens(), reader.view().missing], ["ready", 300, 3]);
});

test("local agents are left to the local readers, and a cloud agent's runs count besides them", async (t) => {
  const agents: FakeAgent[] = [
    { id: agentId(1), updatedAt: NOW - HOUR, runs: [finished(1, [100, 0, 0, 0], NOW - 2 * HOUR)] },
    { id: agentId(3).replace("bc-", "agent-"), updatedAt: NOW, runs: [] },
    { id: agentId(4), updatedAt: NOW, runs: [], raw: { id: "something-else" } },
  ];
  const s = setup(t, agents);
  // The same id without "bc-" is a session on this computer: other work, even if one was made from the other.
  const own = agentId(1).slice(3);
  s.db
    .prepare(
      "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, ?, 'grok-acp', 'grok-4.7', ?, 30, 0, 0, 0, 0)",
    )
    .run(`grok-native:${own}:t1:grok-4.7:0`, "grok-native:" + own, NOW - 2 * HOUR);
  s.saveKey();
  const reader = s.start();
  await reader.tick();
  assert.equal(s.tokens(), 130);
  assert.ok(s.api.requests.every((r) => !r.path.includes("agent-")));
  assert.equal(reader.view().missing, 1, "the entry nobody can read");
});

test("usage recorded by the other Cursor readers isn't touched", async (t) => {
  const s = setup(t, [{ id: agentId(1), updatedAt: NOW, runs: [finished(1, [10, 0, 0, 0], NOW - HOUR)] }]);
  const insert = s.db.prepare(
    "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, 's', ?, ?, ?, 7, 0, 0, 0, 0)",
  );
  insert.run("grok-acp:prompt:0", "grok-acp", "grok-4.7", NOW - HOUR);
  insert.run("grok-native:ffffffff-0000-4000-8000-000000000000:1:grok-4.7:0", "grok-acp", "grok-4.7", NOW - HOUR);
  insert.run("grok:cli:0", "grok", "grok-4.7-build", NOW - HOUR);
  s.saveKey();
  await s.start().tick();
  const origins = agentUsage(s.db, edges, false)
    .models.filter((m) => m.agent === "grok-acp")
    .map((m) => [m.origin, m.input]);
  assert.deepEqual(Object.fromEntries(origins), { "cursor-cloud": 10, "grok-acp": 7, "grok-native": 7, grok: 7 });
});
