// What the strip shows besides what's waiting: working sessions and plan limits (web/src/activity.ts),
// and how the strip's presentation takes working sessions into account (waiting.ts stripView, fitRows).
import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionTokenSummary, type QuotaReading, type Session } from "../web/src/api.ts";
import { activityHeight, dashboardReadings, limitItems, otherGrokStatus, quotaName, workingRows } from "../web/src/activity.ts";
import { ringReadings } from "../web/src/ring.ts";
import { fitRows, stripView } from "../web/src/waiting.ts";

const session = (key: string, state: Session["state"], updatedAt: number | null, extra: Partial<Session> = {}) =>
  ({ key, agent: key.split(":")[0], state, updatedAt, title: null, cwd: null, ...extra }) as Session;

test("working: running sessions not already waiting, newest activity first, named by title or folder", () => {
  const rows = workingRows(
    [
      session("claude:a", "running", 100, { title: "Fix the build", cwd: "C:/code/shop" }),
      session("codex:b", "running", 300, { cwd: "C:/code/blog" }),
      session("claude:c", "running", 200, { title: "Waits too" }),
      session("grok:d", "idle", 400, { title: "Idle" }),
      session("deepseek:e", "running", null),
    ],
    ["claude:c"],
  );
  assert.deepEqual(rows, [
    { key: "codex:b", agent: "codex", title: "blog", folder: null }, // the folder is the title: not twice
    { key: "claude:a", agent: "claude", title: "Fix the build", folder: "shop" },
    { key: "deepseek:e", agent: "deepseek", title: "New session", folder: null },
  ]);
});

test("limits: each agent's fullest window, in the top bar's order; balances and empty readings left out", () => {
  const w = (id: string, short: string, usedPercent: number, resetAt: number | null = null) => ({
    id,
    name: `${short} window`,
    short,
    usedPercent,
    resetAt,
    windowSeconds: null,
  });
  const quotas = [
    { agent: "codex", windows: [w("p", "5h", 12), w("s", "Week", 71.6, 999)], observedAt: 1, source: "" },
    { agent: "deepseek", windows: [], balances: [{ id: "x", label: "", amount: 5, currency: "CNY" }], observedAt: 1, source: "" },
    { agent: "claude", windows: [w("session", "5h", 93), w("product:opus", "Opus", 99)], observedAt: 1, source: "" },
    { agent: "grok", windows: [w("g", "Week", 140)], observedAt: 1, source: "" },
  ] as QuotaReading[];
  assert.deepEqual(limitItems(quotas), [
    { agent: "claude", short: "5h", name: "5h window", percent: 93, level: "high", resetAt: null }, // a product's share doesn't count
    { agent: "codex", short: "Week", name: "Week window", percent: 72, level: "mid", resetAt: 999 },
    { agent: "grok", short: "Week", name: "Week window", percent: 100, level: "high", resetAt: null }, // over 100 shows as 100
  ]);
});

test("a quota has its agent's name, except where it covers more or less than one program", () => {
  const names = ["claude", "codex", "deepseek", "grok", "grok-bot", "antigravity", "grok-acp", "zeta"].map(quotaName);
  assert.deepEqual(names, ["Claude Code", "Codex", "DeepSeek Harness", "Grok CLI", "SuperGrok · Bot", "Antigravity", "Cursor (Grok Build)", "zeta"]);
});

test("the separate Grok sources distinguish failed reads from dated Bot usage, including zero", () => {
  const bot = { agent: "grok-bot", source: "cache", windows: [], observedAt: 123 };
  const cli = { ...bot, agent: "grok", error: "private diagnostic" };
  assert.equal(otherGrokStatus([bot]), "");
  assert.equal(otherGrokStatus([{ ...bot, lastUsedPercent: 0 }]), "Bot stale");
  assert.equal(otherGrokStatus([cli, { ...bot, lastUsedPercent: 0 }]), "CLI refresh failed · Bot stale");
  assert.equal(otherGrokStatus([cli, bot]), "CLI refresh failed");
  assert.equal(otherGrokStatus([{ ...cli, renewalPending: true }, bot]), "CLI renewal pending");
  assert.equal(otherGrokStatus([{ ...bot, error: "read failed" }]), "Bot refresh failed");
});

test("closed Grok sources leave a single Cursor shortcut with no borrowed allowance or account", () => {
  const readings = ["grok", "grok-bot"].map((agent) => ({
    agent,
    account: { plan: "Personal" },
    source: agent,
    observedAt: 1,
    error: "offline",
    windows: [{ id: "week", name: "Weekly", short: "Week", usedPercent: 91, resetAt: null, windowSeconds: null }],
  }));
  const closed = readings.map(({ agent }) => session(agent + ":old", "closed", 1));
  const { main, other } = dashboardReadings(readings, closed);
  assert.deepEqual(other, readings);
  assert.deepEqual(
    main.map((q) => q.agent),
    ["grok-acp"],
  );
  assert.deepEqual(main[0].windows, []);
  assert.equal(main[0].observedAt, null);
  assert.equal(main[0].account, undefined);
  assert.equal(main[0].error, undefined);
  assert.deepEqual(dashboardReadings([], []).main, []);
  const build = session("grok-acp:owner", "running", 2);
  assert.deepEqual(dashboardReadings([], [build]).main, main);
  const verified = { ...readings[0], agent: "grok-acp", error: undefined };
  assert.deepEqual(dashboardReadings([...readings, verified], [build]).main, [verified]);
  for (const state of ["idle", "running", "waiting"] as const) {
    for (const q of readings) {
      const active = dashboardReadings(readings, [...closed, build, session(q.agent + ":new", state, 2)]);
      assert.deepEqual(active.main, [q, ...main]);
      assert.deepEqual(
        active.other,
        readings.filter((r) => r !== q),
      );
    }
  }
  const funded = { ...readings[0], balances: [{ id: "usd", label: "Credits", currency: "USD", amount: 0 }] };
  assert.deepEqual(dashboardReadings([funded], closed).main, [funded]);
});

test("the strip lists limits in the order of the top bar's rings, whatever order they arrive in", () => {
  const agents = ["zeta", "antigravity", "antigravity-acp", "deepseek", "grok-bot", "claude", "grok-acp", "grok", "codex"];
  const quotas = agents.map((agent) => ({
    agent,
    windows: [{ id: "w", name: "Week", short: "Week", usedPercent: 5, resetAt: null, windowSeconds: null }],
    observedAt: 1,
    source: "",
  }));
  const order = ["claude", "codex", "grok-acp", "grok", "grok-bot", "deepseek", "antigravity", "antigravity-acp", "zeta"];
  for (const given of [quotas, [...quotas].reverse()]) {
    assert.deepEqual(
      limitItems(given).map((l) => l.agent),
      order,
    );
    assert.deepEqual(
      ringReadings(given).map((q) => q.agent),
      order,
    );
  }
});

test("the strip's presentation with working sessions", () => {
  assert.deepEqual(stripView(0, "adaptive", null, 5, 0), { kind: "hidden" });
  assert.deepEqual(stripView(0, "adaptive", null, 5, 2), { kind: "working" });
  assert.deepEqual(stripView(0, "adaptive", "collapsed", 5, 2), { kind: "compact" });
  assert.deepEqual(stripView(0, "compact", null, 5, 2), { kind: "compact" });
  assert.deepEqual(stripView(1, "adaptive", null, 5, 2), { kind: "single" }); // waiting comes first; working sits below
  assert.deepEqual(stripView(3, "adaptive", null, 5, 2), { kind: "list", rows: 3, overflow: 0 });
});

test("working rows and limits take room from the waiting list, never below one row", () => {
  assert.equal(activityHeight(0, false), 0);
  assert.equal(activityHeight(2, true), 26 + 2 * 32 + 30);
  assert.equal(activityHeight(9, false), 26 + 3 * 32); // at most three working rows
  assert.equal(fitRows(432), 5);
  assert.equal(fitRows(432, undefined, activityHeight(3, true)), 3);
  assert.equal(fitRows(200, undefined, activityHeight(3, true)), 1);
});

test("Build session totals with missing or partial model calls never imply a complete call count", () => {
  const summary = (agent: string, total: number, calls: number) =>
    sessionTokenSummary(
      session(agent + ":fixture", "idle", 1, { tokens: { total, calls, input: total, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } }),
    );
  assert.equal(summary("grok-acp", 0, 0), undefined);
  assert.equal(summary("grok-acp", 35, 0), "Reported tokens · 35");
  assert.equal(summary("grok-acp", 65, 2), "Reported tokens · 65");
  assert.equal(summary("grok", 65, 2), "Tokens · 65 in 2 calls");
});
