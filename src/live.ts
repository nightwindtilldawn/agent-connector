// Live state of sessions. Claude Code keeps a registry of running sessions in
// ~/.claude/sessions/<pid>.json with a status of busy, waiting or idle; a
// session whose process is gone is closed. Agents without a registry are
// judged by how recently their transcript moved.
import { execFile, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import type { LiveState } from "./api-types.ts";
export type { LiveState } from "./api-types.ts";
import { codexTurnOpen } from "./agents/codex.ts";
import { grokOpenSessions, grokTurnOpen } from "./agents/grok.ts";
import { deepseekTurnOpen } from "./agents/deepseek.ts";

// Which Grok CLI sessions are open, read at most once a second.
let grokOpen = { at: 0, ids: new Set<string>() };
export function openGrokSessions(): Set<string> {
  if (Date.now() - grokOpen.at > 1000) grokOpen = { at: Date.now(), ids: grokOpenSessions() };
  return grokOpen.ids;
}

export interface ClaudeProcess {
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

/** Start times (FILETIME, as text) of these pids; null where Windows won't say (gone, or another user's process). */
export function lookUpStartTimes(pids: number[]): Map<number, string | null> {
  const out = new Map<number, string | null>(pids.map((p) => [p, null]));
  if (process.platform !== "win32" || pids.length === 0) return out;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", startTimeScript(pids)], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  return parseStartTimes(r.stdout ?? "", out);
}

const startTimeScript = (pids: number[]) =>
  `foreach($i in ${pids.join(",")}){try{$p=Get-Process -Id $i -ErrorAction Stop;"$i $($p.StartTime.ToFileTimeUtc())"}catch{}}`;

function parseStartTimes(stdout: string, out: Map<number, string | null>) {
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+) (\d+)$/.exec(line.trim());
    if (m && out.has(Number(m[1]))) out.set(Number(m[1]), m[2]);
  }
  return out;
}

/** The start times Windows gives, without blocking: null for the whole batch when the lookup failed or timed out. */
export function lookUpStartTimesAsync(pids: number[], timeoutMs = 5000): Promise<Map<number, string | null> | null> {
  const out = new Map<number, string | null>(pids.map((p) => [p, null]));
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
  | { kind: "start"; start: string }
  /** No such process, or Windows won't say (another user's). */
  | { kind: "none" }
  /** Couldn't tell now: ask again after `retryAfterMs`. */
  | { kind: "unavailable"; reason: string; retryAfterMs: number };

export interface ProcessEvidenceOptions {
  /** Returns null when the whole lookup failed (timeout, PowerShell missing). */
  lookUp?: (pids: number[]) => Promise<Map<number, string | null> | null>;
  /** Pids per lookup (one PowerShell each). */
  maxBatch?: number;
  /** Pids waiting for a lookup; more are answered "unavailable" at once. */
  maxPending?: number;
  /** Entries kept in all; the oldest goes first. */
  maxEntries?: number;
  /** A start time is checked again after this long (a pid reused between two checks). */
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

  constructor(options: ProcessEvidenceOptions = {}) {
    this.lookUp = options.lookUp ?? ((pids) => lookUpStartTimesAsync(pids));
    this.o = {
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

  /** What's known now, without looking anything up: undefined when nothing fresh is known. */
  peek(pid: number): StartEvidence | undefined {
    const now = this.o.now();
    const failed = this.failures.get(pid);
    if (failed && now < failed.until) return { kind: "unavailable", reason: "Windows didn't say whether the process runs.", retryAfterMs: failed.until - now };
    const e = this.entries.get(pid);
    if (!e) return undefined;
    const ttl = e.evidence.kind === "start" ? this.o.startTtlMs : this.o.noneTtlMs;
    return now - e.at < ttl ? e.evidence : undefined;
  }

  /** Evidence for each pid, looked up where nothing fresh is known. Never throws. */
  async get(pids: number[]): Promise<Map<number, StartEvidence>> {
    const out = new Map<number, StartEvidence>();
    const wanted = [...new Set(pids)];
    for (const pid of wanted) {
      if (this.peek(pid) !== undefined || this.pending.has(pid) || this.inFlight.has(pid)) continue;
      // Waiting includes lookups running now: a hung lookup can't let callers pile up behind it.
      if (this.pending.size + this.inFlight.size >= this.o.maxPending) continue; // answered "unavailable" below
      this.pending.add(pid);
    }
    while (wanted.some((p) => this.pending.has(p) || this.inFlight.has(p))) await this.pump();
    for (const pid of wanted)
      out.set(pid, this.peek(pid) ?? { kind: "unavailable", reason: "Too many process checks waiting.", retryAfterMs: this.o.retryBaseMs });
    return out;
  }

  /** Forgets pids no longer running (their next process may reuse the pid). */
  forgetExcept(living: Set<number>) {
    for (const pid of this.entries.keys()) if (!living.has(pid)) this.entries.delete(pid);
    for (const pid of this.failures.keys()) if (!living.has(pid)) this.failures.delete(pid);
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
    let found: Map<number, string | null> | null = null;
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
      const start = found.get(pid);
      this.entries.delete(pid); // re-inserted last: the map's order is age
      this.entries.set(pid, { evidence: start ? { kind: "start", start } : { kind: "none" }, at: now });
    }
    while (this.entries.size > this.o.maxEntries) this.entries.delete(this.entries.keys().next().value as number);
    while (this.failures.size > this.o.maxEntries) this.failures.delete(this.failures.keys().next().value as number);
  }
}

/** The one shared instance. */
export const processEvidence = new ProcessEvidence();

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

/** Claude Code's registry: one entry per session whose pid is alive (not yet checked against its start time). */
function claudeRegistry(evidence: ProcessEvidence): RegistryEntry[] {
  const dir = join(config.claudeHome, "sessions");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const entries: RegistryEntry[] = [];
  for (const name of names) {
    try {
      const v = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (typeof v.sessionId === "string" && typeof v.pid === "number" && alive(v.pid)) entries.push(v);
    } catch {
      // a registry file being rewritten: read it next time
    }
  }
  evidence.forgetExcept(new Set(entries.map((v) => v.pid)));
  return entries;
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
  const entries = claudeRegistry(evidence);
  const unknown: number[] = [];
  for (const v of entries) {
    const e = typeof v.procStart === "string" ? evidence.peek(v.pid) : undefined;
    if (typeof v.procStart === "string" && e === undefined) unknown.push(v.pid);
    if (e?.kind === "start" && !sameStart(v.procStart, e.start)) continue; // the pid now belongs to another program
    if (e?.kind === "none") continue; // the process is gone, or isn't the user's
    out.set(v.sessionId, toProcess(v));
  }
  if (unknown.length) void evidence.get(unknown);
  return out;
}

/** Claude Code's sessions, checked strictly: running ones, and those whose process couldn't be checked now. */
export interface ClaudeSessionsView {
  live: Map<string, ClaudeProcess>;
  /** Sessions whose process evidence is unavailable right now: neither running nor ended, as far as is known. */
  unavailable: Map<string, { pid: number; reason: string; retryAfterMs: number }>;
}

/** Claude Code's sessions for identity and eligibility: waits for each process's evidence (bounded, shared). */
export async function claudeSessionsVerified(evidence: ProcessEvidence = processEvidence): Promise<ClaudeSessionsView> {
  const entries = claudeRegistry(evidence);
  const found = await evidence.get(entries.filter((v) => typeof v.procStart === "string").map((v) => v.pid));
  const view: ClaudeSessionsView = { live: new Map(), unavailable: new Map() };
  for (const v of entries) {
    const e = found.get(v.pid);
    if (e?.kind === "unavailable") view.unavailable.set(v.sessionId, { pid: v.pid, reason: e.reason, retryAfterMs: e.retryAfterMs });
    else if (!e || (e.kind === "start" && sameStart(v.procStart, e.start))) view.live.set(v.sessionId, toProcess(v));
  }
  return view;
}

/** Transcript activity this recent counts as running, for agents without a registry. */
export const RECENT_MS = 2 * 60 * 1000;

export function stateFor(agent: string, sessionId: string, updatedAt: number | null, claude: Map<string, ClaudeProcess>, file?: string | null): LiveState {
  if (agent === "claude") return claude.get(sessionId)?.status ?? "closed";
  // Grok CLI lists its open sessions; a turn runs from the prompt to turn_completed.
  if (agent === "grok") {
    if (!openGrokSessions().has(sessionId)) return "closed";
    return file && grokTurnOpen(file) ? "running" : "idle";
  }
  // DeepSeek Harness marks turns too; a cold (compressed) session runs nothing.
  if (agent === "deepseek" && file) {
    return deepseekTurnOpen(file) && updatedAt && Date.now() - updatedAt < 30 * 60_000 ? "running" : "closed";
  }
  // Codex says when a turn starts and ends; a turn open for hours was cut off.
  if (agent === "codex" && file) {
    const open = codexTurnOpen(file);
    if (open !== null) return open && updatedAt && Date.now() - updatedAt < 30 * 60_000 ? "running" : "closed";
  }
  return updatedAt && Date.now() - updatedAt < RECENT_MS ? "running" : "closed";
}
