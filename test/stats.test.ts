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
import { breakdown, change, dayStart, periodsFor, previousOf, ticks, amountOf } from "../web/src/statsModel.ts";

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
