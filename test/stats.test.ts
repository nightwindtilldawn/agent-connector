// Stage 6 statistics: the engine's usage per period, session and model (src/stats.ts) and the page's
// arithmetic over it (web/src/statsModel.ts). Days are local, so the clock-change tests pin a time zone.
process.env.TZ = "America/New_York";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { parseEdges, periodOf, repositoryOf, stats } from "../src/stats.ts";
import {
  agentOrder,
  amountOf,
  breakdown,
  change,
  colorsFor,
  compactTokens,
  formatShare,
  coverageOf,
  dayStart,
  daysBetween,
  onlyAgents,
  OTHER_COLOR,
  periodsBetween,
  periodsFor,
  previousBetween,
  previousOf,
  reports,
  SPARE_COLORS,
  type Stats,
  ticks,
} from "../web/src/statsModel.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-stats-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("edges from the page: increasing whole numbers, 2 to 400, else refused", () => {
  assert.deepEqual(parseEdges("10,20,30"), [10, 20, 30]);
  assert.equal(parseEdges(null), null);
  assert.equal(parseEdges("10"), null);
  assert.equal(parseEdges("10,10"), null);
  assert.equal(parseEdges("10,x"), null);
  assert.equal(parseEdges(Array.from({ length: 401 }, (_, i) => i).join(",")), null);
  assert.equal(periodOf([10, 20, 30], 9), -1);
  assert.equal(periodOf([10, 20, 30], 10), 0);
  assert.equal(periodOf([10, 20, 30], 29), 1);
  assert.equal(periodOf([10, 20, 30], 30), -1);
});

test("a project is its git repository: subfolders and linked worktrees count as one; home and missing folders stay", () => {
  const home = join(root, "home");
  const repo = join(home, "code", "shop");
  mkdirSync(join(repo, ".git", "worktrees", "feature"), { recursive: true });
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  writeFileSync(join(repo, ".git", "worktrees", "feature", "commondir"), "../..\n");
  const tree = join(home, "trees", "shop-feature");
  mkdirSync(tree, { recursive: true });
  writeFileSync(join(tree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "feature")}\n`);
  assert.equal(repositoryOf(repo, home), repo);
  assert.equal(repositoryOf(join(repo, "src", "deep"), home), repo);
  assert.equal(repositoryOf(tree, home), repo);
  assert.equal(repositoryOf(home, home), home); // not climbed past
  const gone = join(home, "deleted-project");
  assert.equal(repositoryOf(gone, home), gone);
  // A lowercase drive letter (Antigravity writes c:/...) is the same folder, so the same project.
  if (process.platform === "win32")
    assert.equal(
      repositoryOf(
        join(repo, "src").replace(/^[A-Z]:/, (d) => d.toLowerCase()),
        home,
      ),
      repo,
    );
});

test("the engine sums per period, session and model, and labels sessions that can't be opened", () => {
  const db = openDb(":memory:");
  const transcript = join(root, "a.jsonl");
  writeFileSync(transcript, "{}\n");
  const addSession = db.prepare("INSERT INTO sessions (key, agent, session_id, title, cwd, file, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1)");
  addSession.run("claude:a", "claude", "a", "Fix the build", root, transcript);
  addSession.run("codex:b", "codex", "b", "Old chat", root, join(root, "archived_sessions", "b.jsonl"));
  addSession.run("claude:c", "claude", "c", "Gone", null, join(root, "missing.jsonl"));
  const add = db.prepare(
    "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  add.run("e1", "claude:a", "claude", "opus", 1000, 1, 10, 2, 100, 5);
  add.run("e2", "claude:a", "claude", "opus", 1500, 1, 20, 0, 100, 0);
  add.run("e3", "claude:a", "claude", "haiku", 2500, 0, 3, 0, 0, 0);
  add.run("e4", "codex:b", "codex", "gpt", 2600, 7, 4, 1, 50, 0);
  add.run("e5", "claude:c", "claude", "opus", 2700, 0, 6, 0, 0, 0);
  add.run("e6", "claude:a", "claude", "opus", 500, 0, 99, 0, 0, 0); // before the first edge: left out
  const s = stats(db, [1000, 2000, 3000]);
  const row = (b: number, session: string, model: string) => s.rows.find((r) => r.b === b && r.session === session && r.model === model);
  assert.deepEqual(
    { ...row(0, "claude:a", "opus") },
    { b: 0, session: "claude:a", agent: "claude", model: "opus", input: 2, output: 30, reasoning: 2, cacheRead: 200, cacheWrite: 5 },
  );
  assert.equal(s.rows.length, 4);
  assert.equal(s.sessions["claude:a"].label, null);
  assert.equal(s.sessions["codex:b"].label, "archived");
  assert.equal(s.sessions["claude:c"].label, "unavailable");
  assert.equal(s.sessions["claude:c"].project, null);
  assert.deepEqual(s.firstAt, { claude: 500, codex: 2600 });
  // Counts each agent has ever reported (over the whole ledger): Codex never reported a cache write here.
  assert.deepEqual(s.reported, {
    claude: { reasoning: true, cacheRead: true, cacheWrite: true },
    codex: { reasoning: true, cacheRead: true, cacheWrite: false },
  });

  // The page's views all add up the same rows, whatever the measure.
  for (const m of ["output", "input", "cacheRead", "cacheWrite"] as const) {
    const v = breakdown(s, m);
    const sum = s.rows.reduce((t, r) => t + amountOf(r, m), 0);
    assert.equal(v.total, sum, m);
    assert.equal(
      v.periods.reduce((t, p) => t + p.total, 0),
      sum,
      m,
    );
    assert.equal(
      v.agents.reduce((t, a) => t + a.value, 0),
      sum,
      m,
    );
    for (const a of v.agents)
      assert.equal(
        a.models.reduce((t, x) => t + x.value, 0),
        a.value,
        m,
      );
    assert.equal(
      v.projects.reduce((t, p) => t + p.value, 0),
      sum,
      m,
    );
    for (const p of v.projects)
      assert.equal(
        p.sessions.reduce((t, x) => t + x.value, 0),
        p.value,
        m,
      );
  }
  // New input is input plus cache writes.
  assert.equal(breakdown(s, "input").total, 2 + 0 + 7 + 0 + 5);
  // One period chosen: the rankings narrow to it; the columns still show every period.
  const second = breakdown(s, "output", 1);
  assert.equal(second.total, 3 + 4 + 6);
  assert.deepEqual(
    second.periods.map((p) => p.total),
    [30, 13],
  );
  assert.deepEqual(
    second.agents.map((a) => [a.agent, a.value]),
    [
      ["claude", 9],
      ["codex", 4],
    ],
  );
});

test("periods are local days, from midnight, including a day the clocks change", () => {
  // Sunday Nov 2, 2025: New York's clocks went back, a 25-hour day.
  const now = new Date(2025, 10, 4, 15, 30).getTime(); // Tue 3:30 pm
  const { edges, unit } = periodsFor("7d", now);
  assert.equal(unit, "day");
  assert.equal(edges.length, 8);
  for (const e of edges) assert.equal(new Date(e).getHours(), 0);
  assert.equal(new Date(edges[0]).getDate(), 29); // Oct 29 … Nov 4
  assert.equal(new Date(edges[7]).getDate(), 5);
  const sunday = edges.findIndex((e) => new Date(e).getDate() === 2);
  assert.equal(edges[sunday + 1] - edges[sunday], 25 * 3600_000);
  // Today: hours from midnight up to the end of this hour.
  const today = periodsFor("today", now);
  assert.equal(today.unit, "hour");
  assert.equal(today.edges[0], dayStart(now));
  assert.equal(today.edges.length, 17);
  assert.ok(today.edges[today.edges.length - 1] > now);
});

test("the period compared with is the same length just before, to the same time of day", () => {
  const now = new Date(2025, 10, 4, 15, 30).getTime();
  const [from, to] = previousOf("today", now);
  assert.equal(from, new Date(2025, 10, 3).getTime());
  assert.equal(to, new Date(2025, 10, 3, 15, 30).getTime());
  const [wFrom, wTo] = previousOf("7d", now);
  assert.equal(wFrom, new Date(2025, 9, 22).getTime());
  assert.equal(new Date(wTo).getDate(), 28); // through Oct 28, 3:30 pm: seven days that end where this week's would
  // A change is only given when records reach back that far, and there was something before.
  assert.equal(change(150, 100, 1000, 900), 50);
  assert.equal(change(150, 100, 1000, 1100), null);
  assert.equal(change(150, 0, 1000, 900), null);
  assert.equal(change(150, 100, 1000, undefined), null);
});

test("axis ticks are round and reach the top", () => {
  assert.deepEqual(ticks(0), [0]);
  assert.deepEqual(ticks(90), [0, 50, 100]);
  assert.deepEqual(ticks(2_160_148), [0, 1_000_000, 2_000_000, 3_000_000]);
});

test("custom ranges: one day by hour, up to 92 days by day, longer by week; compared with as many days before", () => {
  const now = new Date(2025, 10, 20, 15, 30).getTime();
  // A past day, the one the clocks went back: 25 hours.
  const day = periodsBetween(new Date(2025, 10, 2).getTime(), new Date(2025, 10, 2).getTime(), now);
  assert.equal(day.unit, "hour");
  assert.equal(day.edges.length, 26);
  assert.equal(day.edges[25], new Date(2025, 10, 3).getTime());
  // Today: as Today.
  assert.deepEqual(periodsBetween(now, now, now), periodsFor("today", now));
  // Either order; whole days, the last one included.
  const two = periodsBetween(new Date(2025, 10, 10).getTime(), new Date(2025, 10, 1).getTime(), now);
  assert.equal(two.unit, "day");
  assert.equal(two.edges.length, 11);
  assert.equal(daysBetween(new Date(2025, 10, 1).getTime(), new Date(2025, 10, 10, 23).getTime()), 10);
  // 120 days: weeks from the first day, the last one shorter.
  const long = periodsBetween(new Date(2025, 6, 1).getTime(), new Date(2025, 9, 28).getTime(), now);
  assert.equal(long.unit, "week");
  assert.equal(long.edges.length, 19); // 17 whole weeks and one of 1 day
  assert.equal(long.edges[18], new Date(2025, 9, 29).getTime());
  assert.equal(long.edges[18] - long.edges[17] <= 25 * 3600_000, true);
  // Compared with: as many days just before; into today, cut at the same point.
  assert.deepEqual(previousBetween(new Date(2025, 10, 1).getTime(), new Date(2025, 10, 10).getTime(), now), [
    new Date(2025, 9, 22).getTime(),
    new Date(2025, 10, 1).getTime(),
  ]);
  const [from, to] = previousBetween(new Date(2025, 10, 14).getTime(), now, now);
  assert.equal(from, new Date(2025, 10, 7).getTime());
  assert.equal(to, new Date(2025, 10, 13, 15, 30).getTime());
});

test("agents come from the registry and the ledger: order, colours, filter, coverage and what each reports", () => {
  const registry = { claude: { chart: "#d97757" }, codex: { chart: "#10a37f" }, idle: { chart: "#000000" } };
  const firstAt = { codex: 300, claude: 100, zeta: 50, alpha: 400, beta: 400, gamma: 500 };
  // Registry order for known agents with records; then the rest by first record, then name.
  const order = agentOrder(registry, firstAt);
  assert.deepEqual(order, ["claude", "codex", "zeta", "alpha", "beta", "gamma"]);
  // Unknown agents take spare colours in that order, then share the "other" colour.
  const colors = colorsFor(order, registry);
  assert.deepEqual(
    order.map((a) => colors[a]),
    ["#d97757", "#10a37f", ...SPARE_COLORS, OTHER_COLOR],
  );
  // A colour stays with its agent when others are filtered out (it comes from the whole order).
  const s: Stats = {
    edges: [0, 200, 400, 600],
    rows: [
      { b: 0, session: "claude:a", agent: "claude", model: "m", input: 1, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      { b: 2, session: "zeta:z", agent: "zeta", model: "z", input: 0, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    ],
    sessions: {},
    firstAt,
    reported: { zeta: { reasoning: false, cacheRead: false, cacheWrite: false } },
  };
  assert.equal(
    breakdown(
      onlyAgents(s, (a) => a !== "claude"),
      "output",
    ).total,
    5,
  );
  assert.deepEqual(
    breakdown(
      onlyAgents(s, (a) => a === "claude"),
      "output",
    ).periods.map((p) => p.total),
    [10, 0, 0],
  );
  // What each reports: output and input always; cache counts only when ever reported (older engines: assume so).
  assert.equal(reports(s, "zeta", "output"), true);
  assert.equal(reports(s, "zeta", "cacheRead"), false);
  assert.equal(reports(s, "claude", "cacheWrite"), true);
  assert.equal(reports({}, "zeta", "cacheWrite"), true);
  // Coverage: not recorded at all, partly, fully.
  assert.deepEqual(coverageOf(50, ["claude", "codex"], firstAt), { kind: "none", missing: ["claude", "codex"] });
  assert.deepEqual(coverageOf(200, ["claude", "codex"], firstAt), { kind: "partial", missing: ["codex"] });
  assert.deepEqual(coverageOf(400, ["claude", "codex"], firstAt), { kind: "full", missing: [] });
});

test("numbers are written one way: compact tokens, honest shares", () => {
  assert.deepEqual([0, 999, 1000, 1049, 15_300, 240_949, 500_000, 999_960, 1_200_000, 676_800_000, 2_000_000_000].map(compactTokens), [
    "0",
    "999",
    "1K",
    "1K",
    "15.3K",
    "240.9K",
    "500K",
    "1M",
    "1.2M",
    "676.8M",
    "2B",
  ]);
  assert.equal(formatShare(0, 100), "0%");
  assert.equal(formatShare(5, 0), "0%");
  assert.equal(formatShare(1, 10_000), "<0.1%");
  assert.equal(formatShare(4, 1000), "0.4%");
  assert.equal(formatShare(55, 1000), "5.5%");
  assert.equal(formatShare(745, 1000), "75%");
  assert.equal(formatShare(9_999, 10_000), ">99.9%");
  assert.equal(formatShare(10, 10), "100%");
});
