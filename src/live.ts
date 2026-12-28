// Live state of sessions. Claude Code keeps a registry of running sessions in
// ~/.claude/sessions/<pid>.json with a status of busy, waiting or idle; a
// session whose process is gone is closed. Agents without a registry are
// judged by how recently their transcript moved.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, win32 } from "node:path";
import { config } from "./config.ts";
import type { LiveState } from "./api-types.ts";
export type { LiveState } from "./api-types.ts";
import { grokActiveEntries } from "./agents/grok.ts";
import { canonicalPath } from "./messaging/projects.ts";

// Which Grok CLI sessions are open, read at most once a second.
let grokOpen = { at: 0, ids: new Set<string>() };
export function openGrokSessions(): Set<string> {
  if (Date.now() - grokOpen.at > 1000) grokOpen = { at: Date.now(), ids: grokSessionsPresent() };
  return grokOpen.ids;
}

/** A FILETIME (100 ns ticks since 1601, as text) in ms since the epoch. */
const fileTimeMs = (ticks: string) => Number(BigInt(ticks) / 10_000n - 11_644_473_600_000n);

/**
 * Canonical paths (projects.ts's canonicalPath) resolved in the background, for checks that must not touch the file
 * system on the event loop, such as presence: an offline drive or a slow share would stall the engine on every scan.
 * `get` answers what's known (the canonical path, or null when it doesn't resolve) or undefined until the first
 * resolution finishes; an answer older than `ttlMs` is refreshed in the background and kept meanwhile.
 */
export class BackgroundCanon {
  private known = new Map<string, { canonical: string | null; at: number }>();
  private pending = new Set<string>();
  private readonly resolve: (path: string) => Promise<string>;
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;
  constructor(resolve: (path: string) => Promise<string> = (p) => realpath(p), ttlMs = 60_000, max = 256, now: () => number = Date.now) {
    this.resolve = resolve;
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
  }

  get(path: string): string | null | undefined {
    const k = this.known.get(path);
    if (!k || this.now() - k.at >= this.ttlMs) this.refresh(path);
    return this.known.get(path)?.canonical;
  }

  private refresh(path: string) {
    if (this.pending.has(path) || this.pending.size >= 16) return;
    // Relative and drive-relative spellings are refused before anything is resolved.
    if (canonicalPath(path, (p) => p) === null) return this.store(path, null);
    this.pending.add(path);
    this.resolve(path)
      .then(
        (real) => canonicalPath(path, () => real),
        () => null,
      )
      .then((canonical) => {
        this.pending.delete(path);
        this.store(path, canonical);
      });
  }

  private store(path: string, canonical: string | null) {
    this.known.delete(path);
    this.known.set(path, { canonical, at: this.now() });
    if (this.known.size > this.max) this.known.delete(this.known.keys().next().value as string);
  }
}

const grokCanon = new BackgroundCanon();

// Registry rows (session, pid, opened) last found not to be Grok's, per evidence cache, with the process start that
// was rejected (null: Windows said no such process). Such a row stays hidden while its evidence is refreshed, and
// while a lookup for that same process can't name its image, so it doesn't flash back.
const grokMismatched = new WeakMap<ProcessEvidence, Map<string, string | null>>();

export interface GrokPresenceOptions {
  /** The executable the user configured (AGENT_CONNECTOR_GROK_EXE), if any. PATH is never searched here. */
  configured?: () => string | undefined;
  /** Where the configured executable's and images' canonical paths are resolved. */
  canon?: BackgroundCanon;
}

/**
 * Grok CLI's open sessions, for the session list (presence): never waits for a lookup and never touches the file
 * system beyond the registry. Grok's registry keeps a row after a crash, and Windows reuses pids, so a row is dropped
 * once its process is known to be gone (or Windows won't say for that pid: another user's), to have started after the
 * session opened, or to be another program. A new or changed row not known yet is shown and checked in the
 * background; one already found not to be Grok's stays hidden until fresh evidence says otherwise. The image counts as
 * Grok's when it's named grok(.exe) or is the configured executable (AGENT_CONNECTOR_GROK_EXE, compared by canonical
 * path, resolved in the background). Messaging eligibility is stricter (src/messaging/integrations/grok.ts).
 */
export function grokSessionsPresent(
  evidence: ProcessEvidence = processEvidence,
  home = config.grokHome,
  { configured = () => process.env.AGENT_CONNECTOR_GROK_EXE || undefined, canon = grokCanon }: GrokPresenceOptions = {},
): Set<string> {
  const open = new Set<string>();
  const unknown: number[] = [];
  const before = grokMismatched.get(evidence);
  const mismatched = new Map<string, string | null>();
  // true or false, or undefined while the comparison can't be made yet.
  const grokImage = (path: string): boolean | undefined => {
    if (/^grok(\.exe)?$/i.test(win32.basename(path))) return true;
    const exe = configured();
    if (!exe) return false;
    const want = canon.get(exe);
    if (want === null) return false;
    const have = canon.get(path);
    return want === undefined || have === undefined ? undefined : have === want;
  };
  for (const row of grokActiveEntries(home)) {
    const key = JSON.stringify([row.sessionId, row.pid, row.opened ?? null]);
    const e = evidence.peek(row.pid);
    if (e === undefined) unknown.push(row.pid);
    const rejected = before?.has(key);
    let hide: { start: string | null } | undefined;
    if (e?.kind === "none") hide = { start: null };
    else if (e?.kind === "start") {
      // The pid's process is newer than the session (a second's grace: presence errs toward showing a session).
      if (row.opened !== undefined && fileTimeMs(e.start) > row.opened + 1000) hide = { start: e.start };
      else {
        const image = e.path === null ? undefined : grokImage(e.path);
        // An image that can't be named or compared now doesn't clear an earlier rejection of this same process.
        if (image === false || (image === undefined && rejected && before?.get(key) === e.start)) hide = { start: e.start };
      }
    } else if (rejected) hide = { start: before?.get(key) ?? null }; // can't tell now: keep the last answer
    if (hide) {
      mismatched.set(key, hide.start);
      continue;
    }
    open.add(row.sessionId);
  }
  grokMismatched.set(evidence, mismatched);
  if (unknown.length) void evidence.get(unknown);
  return open;
}

export interface ClaudeProcess {
  /** Time the workbench read this registry entry. */
  observedAt?: number;
  pid: number;
  sessionId: string;
  status: LiveState;
  name?: string;
  cwd?: string;
}

/** Whether a process with this id is running. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM"; // exists, owned by someone else
  }
}

// Windows reuses process ids, and a Claude Code that didn't exit cleanly leaves
// its registry file behind, so a live pid alone can belong to some other
// program. The registry records the process's start time (a FILETIME,
// `procStart`); it must match the running process's.
//
// Process evidence (docs/stage-7-design.md §7.2) is shared by every check that
// needs it: the session list's presence, Claude Code's identity and its
// per-call eligibility, and other integrations' (Grok's) checks. It caches what
// Windows said about a process, never a decision built on it, and keeps three
// answers apart: a start time, "no such process" (or not ours to read), and
// "couldn't tell now" (the lookup failed or timed out, or the queue is full).
// The last is never cached as an answer: it's retried after a jittered backoff.

/** What Windows says about a running process: its start time (a FILETIME, as text) and executable. */
export interface ProcessStart {
  start: string;
  /** The image path; null when Windows won't say (another user's process, a protected one). */
  path: string | null;
}

const startTimeScript = (pids: number[]) =>
  `foreach($i in ${pids.join(",")}){try{$p=Get-Process -Id $i -ErrorAction Stop;"$i $($p.StartTime.ToFileTimeUtc()) $($p.Path)"}catch{}}`;

function parseStartTimes(stdout: string, out: Map<number, ProcessStart | null>) {
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+) (\d+)(?: (.*))?$/.exec(line.trim());
    if (m && out.has(Number(m[1]))) out.set(Number(m[1]), { start: m[2], path: m[3]?.trim() || null });
  }
  return out;
}

/**
 * What Windows gives for these pids, without blocking: null per pid when it won't say (gone, another user's), null
 * for the whole batch when the lookup failed or timed out. There is deliberately no synchronous version.
 */
export function lookUpStartTimesAsync(pids: number[], timeoutMs = 5000): Promise<Map<number, ProcessStart | null> | null> {
  const out = new Map<number, ProcessStart | null>(pids.map((p) => [p, null]));
  if (process.platform !== "win32" || pids.length === 0) return Promise.resolve(out);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", startTimeScript(pids)],
      { encoding: "utf8", windowsHide: true, timeout: timeoutMs },
      // A pid that isn't running makes PowerShell exit 1: still an answer. Killed (timeout) or not started: none.
      (error, stdout) => resolve(error && ((error as any).killed || typeof (error as any).code === "string") ? null : parseStartTimes(stdout ?? "", out)),
    );
  });
}

export type StartEvidence =
  | { kind: "start"; start: string /** The executable, for checks of process identity; null when not known. */; path: string | null }
  /** No such process, or Windows won't say (another user's). */
  | { kind: "none" }
  /** Couldn't tell now: ask again after `retryAfterMs`. */
  | { kind: "unavailable"; reason: string; retryAfterMs: number };

export interface ProcessEvidenceOptions {
  /** Returns null when the whole lookup failed (timeout, PowerShell missing); a bare string is a start time alone. */
  lookUp?: (pids: number[]) => Promise<Map<number, ProcessStart | string | null> | null>;
  /** Whether a pid is running now (cheap; no lookup). Dead pids are forgotten and answered "none". */
  isAlive?: (pid: number) => boolean;
  /** How often the cache drops dead pids, whoever's they were. */
  pruneEveryMs?: number;
  /** Pids per lookup (one PowerShell each). */
  maxBatch?: number;
  /** Pids waiting for a lookup; more are answered "unavailable" at once. */
  maxPending?: number;
  /** Entries kept in all; the oldest goes first. */
  maxEntries?: number;
  /** A start time is checked again after this long (a pid reused between two checks); strict reads ask for less. */
  startTtlMs?: number;
  /** "No such process" is believed this long. */
  noneTtlMs?: number;
  /** Backoff after a failed lookup: doubles per failure up to the max, with jitter. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  now?: () => number;
  random?: () => number;
}

/**
 * Process start times, cached and looked up without blocking. One lookup runs at a time (whatever the number of
 * callers: concurrency is bounded here, not by any rate limit); callers asking for a pid that's queued or being
 * looked up wait for that same lookup (single flight); the queue and the cache are bounded.
 */
export class ProcessEvidence {
  private readonly lookUp: NonNullable<ProcessEvidenceOptions["lookUp"]>;
  private readonly o: Required<Omit<ProcessEvidenceOptions, "lookUp">>;
  private readonly entries = new Map<number, { evidence: StartEvidence; at: number }>();
  private readonly failures = new Map<number, { count: number; until: number }>();
  private readonly pending = new Set<number>();
  private readonly inFlight = new Set<number>();
  private running: Promise<void> | null = null;
  private prunedAt = Number.NEGATIVE_INFINITY;

  constructor(options: ProcessEvidenceOptions = {}) {
    this.lookUp = options.lookUp ?? ((pids) => lookUpStartTimesAsync(pids));
    this.o = {
      isAlive: options.isAlive ?? alive,
      pruneEveryMs: options.pruneEveryMs ?? 5000,
      maxBatch: options.maxBatch ?? 64,
      maxPending: options.maxPending ?? 256,
      maxEntries: options.maxEntries ?? 1024,
      startTtlMs: options.startTtlMs ?? 10 * 60_000,
      noneTtlMs: options.noneTtlMs ?? 30_000,
      retryBaseMs: options.retryBaseMs ?? 2000,
      retryMaxMs: options.retryMaxMs ?? 30_000,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
    };
  }

  /**
   * What's known now, without looking anything up: undefined when nothing fresh is known. `maxAgeMs` asks for
   * fresher start times than the cache keeps (strict checks: a pid reused between two checks).
   */
  peek(pid: number, maxAgeMs = this.o.startTtlMs): StartEvidence | undefined {
    const now = this.o.now();
    this.prune(now);
    const failed = this.failures.get(pid);
    if (failed && now < failed.until) return { kind: "unavailable", reason: "Windows didn't say whether the process runs.", retryAfterMs: failed.until - now };
    const e = this.entries.get(pid);
    if (!e) return undefined;
    const ttl = e.evidence.kind === "start" ? Math.min(this.o.startTtlMs, maxAgeMs) : this.o.noneTtlMs;
    return now - e.at < ttl ? e.evidence : undefined;
  }

  /** Whether some process has this number now, whoever's it is. */
  runs(pid: number): boolean {
    return this.o.isAlive(pid);
  }

  /** Evidence for each pid, looked up where nothing fresh enough is known. Never throws. */
  async get(pids: number[], maxAgeMs = this.o.startTtlMs): Promise<Map<number, StartEvidence>> {
    const out = new Map<number, StartEvidence>();
    const wanted = [...new Set(pids)];
    const now = this.o.now();
    for (const pid of wanted) {
      // Not running: known at once, without a lookup.
      if (!this.o.isAlive(pid)) {
        this.failures.delete(pid);
        this.entries.delete(pid);
        this.entries.set(pid, { evidence: { kind: "none" }, at: now });
        continue;
      }
      if (this.peek(pid, maxAgeMs) !== undefined || this.pending.has(pid) || this.inFlight.has(pid)) continue;
      // Waiting includes lookups running now: a hung lookup can't let callers pile up behind it.
      if (this.pending.size + this.inFlight.size >= this.o.maxPending) continue; // answered "unavailable" below
      this.pending.add(pid);
    }
    while (wanted.some((p) => this.pending.has(p) || this.inFlight.has(p))) await this.pump();
    for (const pid of wanted)
      out.set(pid, this.peek(pid, maxAgeMs) ?? { kind: "unavailable", reason: "Too many process checks waiting.", retryAfterMs: this.o.retryBaseMs });
    return out;
  }

  /**
   * Drops pids that no longer run, whoever asked about them (their next process may reuse the pid). The cache owns
   * this: no consumer's view of which pids matter can clear another's.
   */
  private prune(now: number) {
    if (now - this.prunedAt < this.o.pruneEveryMs) return;
    this.prunedAt = now;
    for (const [pid, e] of [...this.entries]) if (e.evidence.kind !== "none" && !this.o.isAlive(pid)) this.entries.delete(pid);
    for (const pid of [...this.failures.keys()]) if (!this.o.isAlive(pid)) this.failures.delete(pid);
  }

  private pump(): Promise<void> {
    this.running ??= this.batch().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async batch() {
    const pids = [...this.pending].slice(0, this.o.maxBatch);
    for (const pid of pids) {
      this.pending.delete(pid);
      this.inFlight.add(pid);
    }
    let found: Map<number, ProcessStart | string | null> | null = null;
    try {
      found = await this.lookUp(pids);
    } catch {
      found = null;
    }
    const now = this.o.now();
    for (const pid of pids) {
      this.inFlight.delete(pid);
      if (!found) {
        const count = (this.failures.get(pid)?.count ?? 0) + 1;
        const base = Math.min(this.o.retryMaxMs, this.o.retryBaseMs * 2 ** (count - 1));
        this.failures.set(pid, { count, until: now + Math.round(base * (0.5 + this.o.random() / 2)) });
        continue;
      }
      this.failures.delete(pid);
      const got = found.get(pid);
      const start = typeof got === "string" ? { start: got, path: null } : got;
      this.entries.delete(pid); // re-inserted last: the map's order is age
      this.entries.set(pid, { evidence: start ? { kind: "start", start: start.start, path: start.path } : { kind: "none" }, at: now });
    }
    while (this.entries.size > this.o.maxEntries) this.entries.delete(this.entries.keys().next().value as number);
    while (this.failures.size > this.o.maxEntries) this.failures.delete(this.failures.keys().next().value as number);
  }
}

/** The one shared instance. */
export const processEvidence = new ProcessEvidence();

/** How fresh a start time strict checks (identity, eligibility) accept: a pid reused within it would go unnoticed. */
export const STRICT_EVIDENCE_MS = 30_000;

/**
 * Whether the process that had the number `pid` at `at` still runs, and since when. "gone": no process has the
 * number, or the one that has it began later (Windows uses numbers again), a second's rounding aside. "unknown":
 * Windows didn't say, now or for a process of another user.
 */
async function processSince(evidence: ProcessEvidence, pid: number, at: number): Promise<{ start: number } | "gone" | "unknown"> {
  const e = (await evidence.get([pid], STRICT_EVIDENCE_MS)).get(pid);
  if (!evidence.runs(pid)) return "gone";
  if (e?.kind !== "start") return "unknown";
  const start = fileTimeMs(e.start);
  return start > at + 1000 ? "gone" : { start };
}

/** A log that goes on this long after its session's process was last known alive is written by another one. */
const ELSEWHERE_MS = 60_000;

/**
 * The process each session runs in, for clients that write down which it is and can leave that behind when they die:
 * evidence that a turn was cut off (src/turn-records.ts).
 *
 * What is written down counts only for a turn that began while that process was known alive with the session open in
 * it: at or after its start, as Windows gave it, and no later than when it was last seen running. A session can run
 * on in a process nobody wrote down, so a process that was already gone when first looked at, or was last seen
 * before the turn began, says nothing about the turn.
 *
 * The computer's clock can be set, and times from before that can't be held against times from after it. So a turn whose
 * start was read by this engine run is placed by a clock that nobody sets (`ticks`): the process was seen running after
 * the start was read. Without that, a process that went after the clock was set back, and before it was seen running
 * again, says nothing.
 */
export class SessionProcesses {
  /** `since` and `alive`: when it was first and last seen running, by `ticks`. `wrote`: what its log's last line was then. */
  private known = new Map<
    string,
    { pid: number; at: number; start?: number; until: number; unsure?: boolean; set?: boolean; since?: number; alive?: number; wrote?: number | null }
  >();
  private evidence: ProcessEvidence;
  private now: () => number;
  private ticks: () => number;
  /** The clock against one that nobody sets, at the last look: it only falls when the clock is set back. */
  private set = Number.NEGATIVE_INFINITY;

  constructor(evidence: ProcessEvidence = processEvidence, now: () => number = Date.now, ticks: () => number = () => performance.now()) {
    this.evidence = evidence;
    this.now = now;
    this.ticks = ticks;
  }

  /**
   * `said`: the process the client names for the session, and a time at which it had the session open in it; `open`:
   * it says so now. Left out, it says nothing now, and the process it named last is asked about. `wroteAt`: the time
   * of the last line of the session's log. "gone" only of the process the turn that began at `turnAt` began in.
   * `readAt`: when this engine run read that turn's start, by `ticks`, if it did.
   */
  async look(
    session: string,
    turnAt: number,
    said: { pid: number; at: number; open: boolean } | undefined,
    wroteAt: number | null,
    readAt?: number,
  ): Promise<"running" | "gone" | "unknown"> {
    const set = this.now() - this.ticks();
    if (set < this.set - 1000) for (const other of this.known.values()) other.unsure = other.set = true;
    this.set = set;
    let known = this.known.get(session);
    if (said && said.pid !== known?.pid) this.known.set(session, (known = { pid: said.pid, at: said.at, until: Number.NEGATIVE_INFINITY }));
    if (!known) return "unknown";
    if (said) known.at = Math.max(known.at, said.at);
    const asked = this.ticks();
    const found = await processSince(this.evidence, known.pid, known.at);
    if (found === "unknown") return "unknown";
    if (found !== "gone") {
      if (known.start !== undefined && Math.abs(found.start - known.start) > 1000) {
        // Another process, with the same number.
        known.until = Number.NEGATIVE_INFINITY;
        known.since = known.alive = undefined;
        known.set = false;
      }
      known.start = found.start;
      if (said?.open) {
        known.until = this.now();
        known.unsure = false;
        known.since ??= asked;
        known.alive = asked;
        known.wrote = wroteAt;
      }
      return "running";
    }
    if (known.start === undefined) return "unknown"; // never seen alive
    const { since, alive } = known;
    const ranIn = readAt !== undefined && since !== undefined && alive !== undefined && alive >= readAt;
    if (known.unsure && !ranIn) return "unknown"; // not seen alive since the clock was set
    // Its last word can be later than the last look at it.
    if (said && !known.unsure) known.until = Math.max(known.until, said.at);
    // It began before the process did, unless the clock was set back since, and the start was read later than that.
    if (turnAt < known.start && !(ranIn && known.set && readAt > since)) return "unknown";
    if (turnAt > known.until && !ranIn) return "unknown";
    // The log went on after it: by the clock as it is now, too, if that was set forward since.
    const until = Math.max(known.until, alive === undefined ? known.until : set + alive);
    return wroteAt !== null && wroteAt !== known.wrote && wroteAt > until + ELSEWHERE_MS ? "unknown" : "gone";
  }
}

/** Whether a FILETIME the registry recorded is this running process's start (within a second). */
export function sameStart(recorded: unknown, actual: string | null | undefined): boolean {
  if (typeof recorded !== "string" || !/^\d+$/.test(recorded)) return true; // older registry: nothing to compare
  if (!actual) return false;
  const gap = BigInt(recorded) - BigInt(actual);
  return gap < 10_000_000n && gap > -10_000_000n;
}

interface RegistryEntry {
  pid: number;
  sessionId: string;
  procStart?: unknown;
  status?: string;
  name?: string;
  cwd?: string;
}

type RegistryEntries = RegistryEntry[] & { incomplete?: true; unreadablePids?: Set<number> };

/** Claude Code's registry: one entry per session whose pid is alive (not yet checked against its start time). */
function claudeRegistry(): RegistryEntries {
  const dir = join(config.claudeHome, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return Object.assign([], { incomplete: true as const });
  }
  const entries: RegistryEntries = [];
  for (const name of names) {
    try {
      const v = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (typeof v?.sessionId === "string" && typeof v.pid === "number") {
        if (alive(v.pid)) entries.push(v);
        continue;
      }
    } catch {
      // A live process may be rewriting its registry file.
    }
    const pid = Number(/^([1-9]\d*)\.json$/.exec(name)?.[1]);
    if (Number.isSafeInteger(pid) && alive(pid)) {
      entries.incomplete = true;
      (entries.unreadablePids ??= new Set()).add(pid);
    }
  }
  return entries;
}

// The ordinary presence view tolerates old rows without a start time. Before
// any authenticated review diagnostic require one fresh, unambiguous process.
export async function claudeReviewRecipient(session: string, lookup = lookUpStartTimesAsync) {
  const entries = claudeRegistry();
  const rows = entries.filter((v) => v.sessionId === session);
  if (entries.incomplete || rows.length !== 1) return;
  const { pid, procStart } = rows[0];
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof procStart !== "string" || !/^\d+$/.test(procStart)) return;
  const process = (await lookup([pid]))?.get(pid);
  if (!process?.path || win32.basename(process.path).toLowerCase() !== "claude.exe" || !sameStart(procStart, process.start)) return;
  return JSON.stringify([pid, process.start, process.path]);
}

/**
 * The folder Claude Code's registry shows a session in now, read without waiting: null when it records none,
 * undefined when the session isn't there, is there with two folders, or its file couldn't be read. Not evidence that the
 * session is running: that is claudeSessionsVerified()'s.
 */
export function claudeFolderNow(session: string): string | null | undefined {
  const folders = [...new Set(claudeRegistry().flatMap((v) => (v.sessionId === session ? [v.cwd ?? null] : [])))];
  // Two names of one folder, as its short 8.3 name and its long one, are one.
  const one = folders.length === 1 || new Set(folders.map((f) => canonicalPath(f) ?? f)).size === 1;
  return one ? folders[0] : undefined;
}

/**
 * How old a lookup may be for claudeOpenNow. The decision that asks looks up first (claudeLookAgain) and then reads
 * without waiting, so this is the longest that decision's own last steps may take.
 */
export const OPEN_NOW_EVIDENCE_MS = 5_000;

export interface OpenNowDeps {
  lookUp?: (pids: number[]) => Promise<Map<number, ProcessStart | null> | null>;
  now?: () => number;
}

// What claudeLookAgain found of a session, for the one decision that asked: the start time of each of its numbers,
// null where Windows didn't say. It is no cache: nothing else reads it, nothing else writes it, and the shared
// process evidence (what was known before, what is waiting, what failed) has no part in it.
const lookedAgain = new Map<string, { at: number; starts: Map<number, string | null> }>();
let lookingAgain: Promise<unknown> = Promise.resolve();
const newestLook = new Map<string, object>();

/**
 * Looks up, and waits for it, whose process each of a session's registered numbers is now: what claudeOpenNow then
 * reads. Always a lookup of its own, one at a time. One that failed leaves nothing, so nothing is read as open on it.
 */
export async function claudeLookAgain(session: string, deps: OpenNowDeps = {}): Promise<void> {
  const { lookUp = (pids: number[]) => lookUpStartTimesAsync(pids), now = Date.now } = deps;
  lookedAgain.delete(session);
  for (const [other, looked] of lookedAgain) if (Math.abs(now() - looked.at) >= OPEN_NOW_EVIDENCE_MS) lookedAgain.delete(other);
  const pids = [...new Set(claudeRegistry().flatMap((v) => (v.sessionId === session ? [v.pid] : [])))];
  const looking = lookingAgain.then(() => (pids.length ? lookUp(pids) : new Map<number, ProcessStart | null>())).catch(() => null);
  lookingAgain = looking;
  const mine = {};
  newestLook.set(session, mine);
  const found = await looking;
  // Only a session's newest lookup says anything of it. An earlier one that comes back afterwards says nothing.
  if (newestLook.get(session) !== mine) return;
  newestLook.delete(session);
  if (found) lookedAgain.set(session, { at: now(), starts: new Map(pids.map((pid) => [pid, found.get(pid)?.start ?? null])) });
}

/**
 * Whether Claude Code has a session open now, read without waiting: its folder where it has, false where it isn't
 * registered or no process has its number, undefined wherever that can't be told for certain: a registry that
 * couldn't be read whole, a row of the session with no start time recorded, a row claudeLookAgain didn't look up for
 * this session in the last OPEN_NOW_EVIDENCE_MS (none was made, it failed, or the row came after it), a row Windows
 * didn't say the start time of, or two folders. One row that can't be told makes the whole answer untold, whatever
 * the others say. It looks nothing up: claudeLookAgain does, and a caller that decides on this asks that first. What
 * is left is what any reading leaves: a process that ends, and whose number another program takes, between that
 * lookup and this read.
 */
export function claudeOpenNow(session: string, deps: Pick<OpenNowDeps, "now"> = {}): { workspace: string | null } | false | undefined {
  // One reading of the registry says both whether it is open and where: never a second look's folder.
  const entries = claudeRegistry();
  // A file that couldn't be read may be another row of this session, in another folder.
  if (entries.incomplete) return undefined;
  const looked = lookedAgain.get(session);
  const starts = looked && Math.abs((deps.now ?? Date.now)() - looked.at) < OPEN_NOW_EVIDENCE_MS ? looked.starts : undefined;
  const open: Array<string | null> = [];
  // The registry lists a row only while some process has its number.
  for (const v of entries) {
    if (v.sessionId !== session) continue;
    // A number alone doesn't say whose process it is. Without a start time the registry recorded as one, that
    // can't be told, and what can't be told is never taken as open: not for this row, and not for the session.
    if (typeof v.procStart !== "string" || !/^\d+$/.test(v.procStart)) return undefined;
    // Only what was looked up for this decision, and came back with an answer, says whose the process is.
    const start = starts?.get(v.pid);
    if (start == null) return undefined;
    // Another program's process under the number: this row is no open session.
    if (sameStart(v.procStart, start)) open.push(v.cwd ?? null);
  }
  if (!open.length) return false;
  // Two names of one folder, as its short 8.3 name and its long one, are one. Two folders are no answer.
  const one = new Set(open).size === 1 || new Set(open.map((f) => canonicalPath(f) ?? f)).size === 1;
  return one ? { workspace: open[0] } : undefined;
}

const toProcess = (v: RegistryEntry): ClaudeProcess => ({
  pid: v.pid,
  sessionId: v.sessionId,
  status: v.status === "busy" ? "running" : v.status === "waiting" ? "waiting" : "idle",
  name: v.name,
  cwd: v.cwd,
});

/**
 * Claude Code's running sessions, for the session list (presence): never waits for a lookup. A session whose
 * start time isn't known yet, or couldn't be had, is shown (and checked in the background); one whose pid belongs
 * to another program is not. Strict checks use claudeSessionsVerified().
 */
export function claudeProcesses(evidence: ProcessEvidence = processEvidence): Map<string, ClaudeProcess> {
  const out = new Map<string, ClaudeProcess>();
  const entries = claudeRegistry();
  const unknown: number[] = [];
  for (const v of entries) {
    const e = typeof v.procStart === "string" ? evidence.peek(v.pid) : undefined;
    if (typeof v.procStart === "string" && e === undefined) unknown.push(v.pid);
    if (e?.kind === "start" && !sameStart(v.procStart, e.start)) continue; // the pid now belongs to another program
    if (e?.kind === "none") continue; // the process is gone, or isn't the user's
    out.set(v.sessionId, { ...toProcess(v), observedAt: Date.now() });
  }
  if (unknown.length) void evidence.get(unknown);
  return out;
}

/** Claude Code's sessions, checked strictly: running ones, and those whose process couldn't be checked now. */
export interface ClaudeSessionsView {
  live: Map<string, ClaudeProcess>;
  /** Sessions whose process evidence is unavailable right now: neither running nor ended, as far as is known. */
  unavailable: Map<string, { pid: number; reason: string; retryAfterMs: number }>;
  /** The registry couldn't be read whole (its folder, or a file being rewritten): a session's absence proves nothing. */
  incomplete?: boolean;
  /** Known affected processes for a partial file read. Absent when the whole directory was unreadable. */
  unreadablePids?: ReadonlySet<number>;
}

/** Claude Code's sessions for identity and eligibility: waits for each process's evidence (bounded, shared). */
export async function claudeSessionsVerified(evidence: ProcessEvidence = processEvidence): Promise<ClaudeSessionsView> {
  const entries = claudeRegistry();
  const found = await evidence.get(
    entries.filter((v) => typeof v.procStart === "string").map((v) => v.pid),
    STRICT_EVIDENCE_MS,
  );
  const view: ClaudeSessionsView = { live: new Map(), unavailable: new Map(), ...(entries.incomplete ? { incomplete: true } : {}) };
  if (entries.unreadablePids) view.unreadablePids = entries.unreadablePids;
  for (const v of entries) {
    const e = found.get(v.pid);
    if (e?.kind === "unavailable") view.unavailable.set(v.sessionId, { pid: v.pid, reason: e.reason, retryAfterMs: e.retryAfterMs });
    else if (!e || (e.kind === "start" && sameStart(v.procStart, e.start))) view.live.set(v.sessionId, toProcess(v));
  }
  return view;
}

/** Transcript activity this recent counts as running, for agents without a registry. */
export const RECENT_MS = 2 * 60 * 1000;
