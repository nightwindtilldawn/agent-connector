// Token usage a provider keeps for agents that run on its own computers
// (docs/cursor-cloud-usage.md). Nothing about those runs is in this computer's
// session files, so the provider is asked, with a key the owner saved for this only.
//
// - A source (src/agents/cursor-cloud-usage.ts) knows one provider's addresses
//   and answers. This file knows none: what to read next, how a reading becomes
//   ledger rows, and what is still missing.
// - One ledger row per run, replaced when the provider's count changes, so
//   reading a run again never counts it twice.
// - A count already recorded is never replaced by "no count", and a run without
//   one never holds back the others.
// - Runs on the provider's computers and sessions on this one are different work:
//   both count.
// - The engine never holds the key: src/cloud-usage-worker.ts opens it, asks,
//   and answers with numbers.
import { join } from "node:path";
import type { CloudUsageStatus } from "./api-types.ts";
import type { Db } from "./db.ts";
import { statOrNull } from "./files.ts";
import { readJsonFile, writeJsonFile } from "./json-file.ts";
import { logOnce, recovered } from "./log-once.ts";
import { writeTransaction } from "./transaction.ts";

/** As the ledger keeps them: input is without either cache count. */
export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * measured: it ended, and the provider gave its count. zero: it ended without using any.
 * waiting: it goes on, perhaps with a count so far, or its count may still come.
 * missing: it used tokens and the provider gives no usable count.
 */
export type RunState = "measured" | "zero" | "waiting" | "missing";

export interface CloudRun {
  id: string;
  at: number;
  state: RunState;
  counts?: TokenCounts;
}

export interface CloudAgent {
  id: string;
  /** Changes whenever the provider says the agent changed. */
  stamp: string;
  updatedAt: number;
  runs: CloudRun[];
  /** What the provider counts for the whole agent. Some of it may be tied to no run. */
  total?: TokenCounts;
  /** The answer for this agent couldn't be used. It is tried again later. */
  failed?: boolean;
}

/** What is remembered of an agent between readings. Numbers only, no titles or text. */
export interface KnownAgent {
  stamp: string;
  updatedAt: number;
  readAt: number;
  measured: number;
  zero: number;
  waiting: number;
  missing: number;
  /** 1 when its last answer couldn't be used. The rest is then as it was before. */
  failed: number;
  /** Runs whose recorded count was read before they ended. */
  sofar: string[];
}
export type KnownAgents = Record<string, KnownAgent>;

/** off: no key saved. refused: the provider doesn't take the key. */
export type CloudProblem = "off" | "refused" | "limited" | "unreachable" | "unreadable";

export interface CloudPass {
  /** Every agent the account has, or null when the list wasn't read to its end. */
  listed: string[] | null;
  /** Listed entries that aren't a cloud agent this source knows how to read. */
  unknown: number;
  agents: CloudAgent[];
  /** More agents are due than one pass reads. */
  more: boolean;
  problem?: CloudProblem;
  retryAt?: number;
}

export interface CloudReadOptions {
  key: string;
  known: KnownAgents;
  now: number;
  fetch: typeof fetch;
}

export interface CloudUsageSource {
  /** Also the prefix of its ledger keys. */
  id: string;
  /** The agent its usage is reported under. */
  agent: string;
  validKey(key: unknown): key is string;
  read(options: CloudReadOptions): Promise<CloudPass>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const PASS_MS = 5 * MINUTE;
/** While older agents are still being read: soon, and well inside a provider's hourly limit. */
export const BACKFILL_MS = 2 * MINUTE;

/**
 * Whether an agent needs reading again. A missing count is asked for again too: providers correct these later. One
 * whose answer couldn't be used waits like the others, so it never holds up the agents behind it.
 */
export function due(agent: { stamp: string; updatedAt: number }, known: KnownAgent | undefined, now: number) {
  if (known?.stamp !== agent.stamp) return true;
  const recent = now - agent.updatedAt < DAY;
  if (recent && known.waiting) return true;
  const wait = recent || known.failed ? 30 * MINUTE : known.waiting || known.missing ? 6 * HOUR : Number.POSITIVE_INFINITY;
  return now - known.readAt >= wait;
}

export const totalOf = (c: TokenCounts) => c.input + c.output + c.cacheRead + c.cacheWrite;

const each = (of: (kind: keyof TokenCounts) => number): TokenCounts => ({
  input: of("input"),
  output: of("output"),
  cacheRead: of("cacheRead"),
  cacheWrite: of("cacheWrite"),
});
export const sumOf = (all: TokenCounts[]) => each((kind) => all.reduce((n, counts) => n + counts[kind], 0));

/** What `total` has beyond the runs' sum, or undefined when it has less than that in any count. */
export function beyond(total: TokenCounts, runs: TokenCounts): TokenCounts | undefined {
  const rest = each((kind) => total[kind] - runs[kind]);
  return Object.values(rest).every((n) => n >= 0) ? rest : undefined;
}

interface Row {
  at: number;
  counts: TokenCounts;
}
const countsOf = (rows: Map<string, Row>) => sumOf([...rows.values()].map((row) => row.counts));

/** Writes one agent's reading, all of it or none, and says what is known of the agent now. */
export function recordCloudAgent(
  db: Db,
  source: Pick<CloudUsageSource, "id" | "agent">,
  agent: CloudAgent,
  now: number,
  known?: KnownAgent,
): { known: KnownAgent; written: number } {
  const { stamp, updatedAt } = agent;
  if (agent.failed) {
    const as = known ?? { measured: 0, zero: 0, waiting: 0, missing: 0, sofar: [] };
    return { known: { ...as, stamp, updatedAt, readAt: now, failed: 1 }, written: 0 };
  }
  const session = `${source.id}:${agent.id}`;
  const prefix = session + ":";
  const restKey = prefix + "rest";
  return writeTransaction(db, () => {
    const had = new Map(
      db
        .prepare("SELECT key, at, input, output, cache_read AS cacheRead, cache_write AS cacheWrite FROM events WHERE key GLOB ?")
        .all(prefix + "*")
        .map(({ key, at, ...counts }) => [String(key), { at: Number(at), counts: counts as unknown as TokenCounts }]),
    );
    const hadRest = had.get(restKey);
    had.delete(restKey);
    const given = new Map(agent.runs.flatMap((run) => (run.counts ? [[prefix + run.id, { at: run.at, counts: run.counts }] as const] : [])));
    // Runs that had a count and now have none keep it.
    const lost = !agent.total || [...had.keys()].some((key) => !given.has(key));
    const rows = new Map(had);
    // While the provider leaves counts out, it may leave parts of the others out too: they only grow.
    for (const [key, row] of given) if (!lost || !had.has(key) || totalOf(row.counts) > totalOf(had.get(key)!.counts)) rows.set(key, row);
    const before = countsOf(had);
    const after = countsOf(rows);
    const outside = agent.total && beyond(agent.total, after);
    let rest = outside && totalOf(outside) ? { at: Math.max(...agent.runs.map((run) => run.at), 0) || updatedAt, counts: outside } : undefined;
    if (lost && hadRest) {
      // It may leave parts out of the agent's total as well. What the runs gained may have been in the rest before.
      const left = each((kind) => Math.max(0, hadRest.counts[kind] - Math.max(0, after[kind] - before[kind])));
      if (totalOf(left) > (rest ? totalOf(rest.counts) : 0)) rest = { at: hadRest.at, counts: left };
    }
    let written = 0;
    const write = db.prepare(`INSERT OR REPLACE INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
      VALUES (?, ?, ?, 'Unknown', ?, ?, ?, 0, ?, ?)`);
    const store = (key: string, row: Row, old: Row | undefined) => {
      if (JSON.stringify(row) === JSON.stringify(old)) return;
      const { input, output, cacheRead, cacheWrite } = row.counts;
      write.run(key, session, source.agent, row.at, input, output, cacheRead, cacheWrite);
      written++;
    };
    for (const [key, row] of rows) store(key, row, had.get(key));
    if (rest) store(restKey, rest, hadRest);
    else if (hadRest) {
      db.prepare("DELETE FROM events WHERE key=?").run(restKey);
      written++;
    }
    // A count that was read while its run went on isn't the run's whole count. Nor is one nothing is remembered of.
    const states = new Map(agent.runs.map((run) => [prefix + run.id, run.state]));
    const sofar: string[] = [];
    const of = { measured: 0, zero: 0, waiting: 0, missing: 0 };
    for (const key of new Set([...states.keys(), ...rows.keys()])) {
      const id = key.slice(prefix.length);
      const state = states.get(key) ?? "missing";
      const whole = state === "measured" || (had.has(key) && !given.has(key) && !!known && !known.sofar.includes(id));
      // It did use tokens when a count was ever read.
      of[whole ? "measured" : state === "zero" && rows.has(key) ? "missing" : state]++;
      if (rows.has(key) && !whole) sofar.push(id);
    }
    return { known: { stamp, updatedAt, readAt: now, ...of, failed: 0, sofar }, written };
  });
}

interface Saved {
  version: 1;
  readAt: number;
  unknown: number;
  agents: KnownAgents;
}
const empty = (): Saved => ({ version: 1, readAt: 0, unknown: 0, agents: {} });
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;

function savedState(path: string): Saved {
  const read = readJsonFile(path);
  const value = read.state === "ok" ? (read.value as Saved) : undefined;
  if (value?.version !== 1 || !count(value.readAt) || !count(value.unknown) || !value.agents || typeof value.agents !== "object") return empty();
  const agents: KnownAgents = {};
  for (const [id, a] of Object.entries(value.agents))
    if (
      a &&
      typeof a.stamp === "string" &&
      [a.updatedAt, a.readAt, a.measured, a.zero, a.waiting, a.missing, a.failed].every(count) &&
      Array.isArray(a.sofar) &&
      a.sofar.every((run) => typeof run === "string")
    )
      agents[id] = a;
  return { ...value, agents };
}

export interface CloudReaderOptions {
  db: Db;
  source: Pick<CloudUsageSource, "id" | "agent">;
  /** Where what was read is remembered. Losing it only means reading everything again. */
  stateFile: string;
  /** The protected key store. It is only looked at for its time, never opened here. */
  keyFile: string;
  read(known: KnownAgents): Promise<CloudPass | null>;
  changed(): void;
  now?: () => number;
}

/** One source's readings: when to look, and what the Usage page is told. */
export function cloudUsageReader({ db, source, stateFile, keyFile, read, changed, now = Date.now }: CloudReaderOptions) {
  let saved = savedState(stateFile);
  let problem: CloudProblem | undefined;
  let more = false;
  let next = 0;
  /** The key store's time when a pass last started. A new key is read at once; a refused or removed one isn't tried again. */
  let tried: number | undefined;
  let busy = false;

  function stateNow(): CloudUsageStatus["state"] {
    if (tried === undefined || problem === "off") return "off";
    if (problem === "refused") return "refused";
    // Asked to slow down: it goes on by itself.
    if (problem && problem !== "limited") return "failed";
    return !saved.readAt || more || problem ? "reading" : "ready";
  }

  function view(): CloudUsageStatus {
    const agents = Object.values(saved.agents);
    const sum = (of: (a: KnownAgent) => number) => agents.reduce((n, a) => n + of(a), 0);
    return {
      id: source.id,
      state: stateNow(),
      ...(saved.readAt ? { readAt: saved.readAt } : {}),
      agents: agents.length,
      measured: sum((a) => a.measured),
      waiting: sum((a) => a.waiting),
      missing: sum((a) => a.missing + a.failed) + saved.unknown,
    };
  }

  function take(pass: CloudPass) {
    const at = now();
    const agents = { ...saved.agents };
    if (pass.listed) {
      const listed = new Set(pass.listed);
      for (const id of Object.keys(agents)) if (!listed.has(id)) delete agents[id];
    }
    for (const agent of pass.agents) agents[agent.id] = recordCloudAgent(db, source, agent, at, agents[agent.id]).known;
    saved = { version: 1, readAt: pass.listed ? at : saved.readAt, unknown: pass.listed ? pass.unknown : saved.unknown, agents };
    writeJsonFile(stateFile, saved);
  }

  /** Cheap when there is nothing to do: one look at the key store's time. */
  async function tick() {
    if (busy) return;
    const stamp = statOrNull(keyFile)?.mtimeMs;
    const before = JSON.stringify(view());
    if (stamp === undefined) {
      tried = undefined;
      problem = undefined;
      more = false;
    } else if (stamp !== tried || (problem !== "off" && problem !== "refused" && now() >= next)) {
      busy = true;
      if (stamp !== tried) problem = undefined;
      tried = stamp;
      try {
        const pass = await read(saved.agents);
        if (pass) take(pass);
        problem = pass ? pass.problem : "unreachable";
        more = !!pass?.more;
        next = Math.max(now() + (more ? BACKFILL_MS : PASS_MS), pass?.retryAt ?? 0);
        recovered(source.id, `[usage] ${source.id}: read again`);
      } catch (error) {
        problem = "unreadable";
        next = now() + PASS_MS;
        logOnce(source.id, `[usage] ${source.id}: couldn't record what was read`, error);
      } finally {
        busy = false;
      }
    }
    if (JSON.stringify(view()) !== before) changed();
  }
  return { tick, view };
}

export const cloudStateFile = (dataDir: string, source: string) => join(dataDir, "cloud-usage", source + ".json");
