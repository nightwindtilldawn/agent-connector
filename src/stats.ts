// Stage 6, statistics: token usage over periods the page chooses. The page
// sends the edges of its periods (local midnights or hours, which only it
// knows), and gets back usage summed per period, session and model, plus what
// it needs to group and label those sessions. Every view on the page (by agent,
// by model, by project, by session) adds up these same rows, so the totals
// agree at every step.
//
// Sessions: each row carries its session's title and folder, its project (the
// git repository the folder belongs to, so subfolders and linked worktrees
// count as one; otherwise the folder as recorded), and why it can't be opened
// when it can't: a Codex review thread, a chat archived in Codex, or a
// transcript that's gone. Their tokens count either way.
//
// Not here: Grok Bot, which reports no token counts (the page says so), and a
// count of "calls": one ledger row isn't one model call for every agent.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Db } from "./db.ts";
import { codexIsArchived, codexIsReviewer } from "./agents/codex.ts";
import { statOrNull } from "./files.ts";
import { antigravitySessions } from "./agents/antigravity.ts";

/** Usage in one period, for one session and model. */
export interface StatsRow {
  /** The period: edges[b] ≤ at < edges[b + 1]. */
  b: number;
  session: string;
  agent: string;
  model: string;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export type SessionLabel = "review" | "archived" | "unavailable";

export interface StatsSession {
  key: string;
  agent: string;
  title: string | null;
  cwd: string | null;
  /** Its git repository's folder, else its own; null when it has none. */
  project: string | null;
  /** Why it can't be opened in the workbench; null when it can. */
  label: SessionLabel | null;
}

export interface Stats {
  edges: number[];
  rows: StatsRow[];
  sessions: Record<string, StatsSession>;
  /** Each agent's earliest recorded usage, over the whole ledger. */
  firstAt: Record<string, number>;
  /**
   * Which optional counts each agent has ever reported, over the whole ledger:
   * an agent that has never reported a cache read or write, or reasoning, most
   * likely doesn't report it at all, so the page says "not reported" rather
   * than showing a zero.
   */
  reported: Record<string, Reported>;
}

export interface Reported {
  reasoning: boolean;
  cacheRead: boolean;
  cacheWrite: boolean;
}

/** Periods at most: 90 days, or a day of hours, with room to spare. */
export const MAX_EDGES = 400;

/** Edges as the page sends them: increasing whole numbers, 2 to MAX_EDGES of them; null otherwise. */
export function parseEdges(text: string | null): number[] | null {
  if (!text) return null;
  const edges = text.split(",").map(Number);
  if (edges.length < 2 || edges.length > MAX_EDGES) return null;
  for (let i = 0; i < edges.length; i++) {
    if (!Number.isSafeInteger(edges[i]) || (i > 0 && edges[i] <= edges[i - 1])) return null;
  }
  return edges;
}

/** The period an instant falls in, or -1 outside them all. */
export function periodOf(edges: number[], at: number): number {
  if (at < edges[0] || at >= edges[edges.length - 1]) return -1;
  let lo = 0;
  let hi = edges.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (edges[mid] <= at) lo = mid;
    else hi = mid;
  }
  return lo;
}

// ---- Projects: a folder's git repository ----

const repos = new Map<string, string | null>();

/**
 * The repository a folder belongs to: the nearest folder above it (or itself)
 * holding `.git`. A linked worktree's `.git` is a file naming the main
 * repository's git folder, so the worktree counts as that repository. The
 * search stops at the home folder, so a session started there stays its own.
 * A folder that no longer exists stays as recorded.
 */
export function repositoryOf(cwd: string, home = homedir()): string {
  // Windows paths ignore case, and agents differ on the drive letter (c:\ or C:\): one project either way.
  const start = resolve(cwd).replace(/^[a-z]:/, (d) => d.toUpperCase());
  if (repos.has(start)) return repos.get(start) ?? start;
  let found: string | null = null;
  const stop = resolve(home).toLowerCase();
  for (let dir = start; ; ) {
    const git = join(dir, ".git");
    if (existsSync(git)) {
      found = mainRepository(git) ?? dir;
      break;
    }
    if (dir.toLowerCase() === stop) break;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  repos.set(start, found);
  return found ?? start;
}

/** For a worktree's `.git` file, the main repository's folder; null for an ordinary `.git` folder or anything unreadable. */
function mainRepository(git: string): string | null {
  try {
    if (statSync(git).isDirectory()) return null;
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"));
    if (!m) return null;
    const gitdir = resolve(dirname(git), m[1].trim());
    // <repo>/.git/worktrees/<name>: commondir points back at <repo>/.git.
    let common = gitdir;
    try {
      const c = readFileSync(join(gitdir, "commondir"), "utf8").trim();
      common = isAbsolute(c) ? c : resolve(gitdir, c);
    } catch {} // no commondir: a submodule or a plain gitdir link
    return basename(common) === ".git" ? dirname(common) : null;
  } catch {
    return null;
  }
}

// ---- The query ----

function labelOf(agent: string, file: string | null): SessionLabel | null {
  if (agent === "codex" && file && codexIsReviewer(file)) return "review";
  if (agent === "codex" && file && codexIsArchived(file)) return "archived";
  if (!file || !statOrNull(file)) return "unavailable";
  return null;
}

export function stats(db: Db, edges: number[]): Stats {
  const from = edges[0];
  const to = edges[edges.length - 1];
  const sums = new Map<string, StatsRow>();
  const events = db
    .prepare(
      `SELECT session, agent, model, at, input, output, reasoning, cache_read AS cacheRead, cache_write AS cacheWrite
       FROM events WHERE at >= ? AND at < ?`,
    )
    .all(from, to) as any[];
  for (const e of events) {
    const b = periodOf(edges, e.at);
    if (b < 0) continue;
    const id = `${b}\u0000${e.session}\u0000${e.model}`;
    let row = sums.get(id);
    if (!row) {
      row = { b, session: e.session, agent: e.agent, model: e.model, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
      sums.set(id, row);
    }
    row.input += Number(e.input);
    row.output += Number(e.output);
    row.reasoning += Number(e.reasoning);
    row.cacheRead += Number(e.cacheRead);
    row.cacheWrite += Number(e.cacheWrite);
  }
  const rows = [...sums.values()];

  const sessions: Record<string, StatsSession> = {};
  const keys = [...new Set(rows.map((r) => r.session))];
  const info = db.prepare("SELECT key, agent, title, cwd, file FROM sessions WHERE key = ?");
  for (const key of keys) {
    let s = info.get(key) as any;
    let own = false;
    if (!s && key.startsWith("antigravity:")) {
      const a = antigravitySessions(1, key.slice("antigravity:".length))[0];
      if (a) {
        s = { agent: "antigravity", title: a.title, cwd: a.cwd };
        own = true; // opens in the workbench like any other session
      }
    }
    const agent = s?.agent ?? key.split(":")[0];
    const cwd: string | null = s?.cwd ?? null;
    sessions[key] = {
      key,
      agent,
      title: s?.title ?? null,
      cwd,
      project: cwd ? repositoryOf(cwd) : null,
      label: own ? null : labelOf(agent, s?.file ?? null),
    };
  }

  const firstAt: Record<string, number> = {};
  const reported: Record<string, Reported> = {};
  const perAgent = db.prepare(
    `SELECT agent, MIN(at) AS first, MAX(reasoning > 0) AS reasoning, MAX(cache_read > 0) AS cacheRead, MAX(cache_write > 0) AS cacheWrite
     FROM events GROUP BY agent`,
  );
  for (const r of perAgent.all() as any[]) {
    firstAt[r.agent] = Number(r.first);
    reported[r.agent] = { reasoning: Boolean(r.reasoning), cacheRead: Boolean(r.cacheRead), cacheWrite: Boolean(r.cacheWrite) };
  }
  return { edges, rows, sessions, firstAt, reported };
}
