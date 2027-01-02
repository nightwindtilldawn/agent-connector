// Plan limits: how much of each agent's usage windows is spent, and when they
// reset. One reader per agent answers with a QuotaReading; this file paces
// them, keeps the last good windows when a read fails, and remembers them
// across restarts in quotas.json.
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BalanceBook } from "./balances.ts";
import { writeJsonFile } from "./json-file.ts";
import type { UsageWindow } from "./team-provider-stops.ts";

export interface QuotaWindow {
  /** Stable within the agent: "session", "weekly", "weekly-opus", "codex:primary"… */
  id: string;
  name: string;
  /** "5h", "Week", "Opus"… */
  short: string;
  usedPercent: number;
  /** ms since epoch, when known */
  resetAt: number | null;
  windowSeconds: number | null;
}

export interface QuotaReading {
  /** Account-wide information only. Never authority for a managed turn. */
  accountSignal?: import("./billing-types.ts").AccountSignal;
  agent: string;
  /** `id`: which account, when the reader can tell; balances are kept apart per account. */
  account?: { id?: string; label?: string; plan?: string };
  windows: QuotaWindow[];
  /** When the numbers were fetched from the service (not when we read them). */
  observedAt: number | null;
  /** Where they came from, in words: "Claude Code engine", "Claude Code's own record"… */
  source: string;
  /** Something to tell the user that is not a failure ("No plan limits for an API key"). */
  notice?: string;
  /**
   * Money left, for agents billed by balance rather than by usage windows: one
   * per billing pool and currency, in the currency the provider reports. A
   * listed zero is a confirmed zero. `pool` says which pool ("normal",
   * "bonus"…); the engine adds `key` and `reference` (balances.ts).
   */
  balances?: Array<{
    id: string;
    label: string;
    amount: number;
    currency: string;
    pool?: string;
    key?: string;
    reference?: { amount: number; setAt: number; how: "first" | "highest" | "user" };
  }>;
  /** The currency this account's toolbar ring shows (balances.ts). */
  toolbarCurrency?: string;
  /** Every pool this account has had, listed now or not (balances.ts). */
  pools?: Array<{
    key: string;
    pool: string;
    currency: string;
    label: string;
    amount: number;
    seenAt: number;
    reported: boolean;
    retired: boolean;
    reference: { amount: number; setAt: number; how: "first" | "highest" | "user" };
  }>;
  /** Observed balance decreases of every pool of this account, by local day, in each pool's currency (balances.ts). */
  decreases?: Array<{ key: string; pool: string; currency: string; day: string; amount: number }>;
  /** Other sign-ins of this agent with balance history kept apart (balances.ts). */
  otherSignIns?: number;
  /** The balance history couldn't be loaded or saved (balances.ts). */
  balanceRecordError?: string;
  /** Why the last read failed; the windows shown are then older ones. */
  error?: string;
  /** The client has to renew its own sign-in before another read can be made. */
  renewalPending?: boolean;
}

export interface QuotaReader {
  agent: string;
  /** Least time between reads that reach the service. */
  everyMs: number;
  /** Null: the agent isn't on this computer, show nothing. */
  read(): Promise<QuotaReading | null>;
}

/** A shown percentage stays within 0–100. */
export const clampPercent = (n: number) => Math.max(0, Math.min(100, n));

export class Quotas extends EventEmitter {
  private readings = new Map<string, QuotaReading>();
  private lastRead = new Map<string, number>();
  private running = new Set<string>();
  private readonly file: string;
  private readonly readers: QuotaReader[];
  /** Balance references, spending and the toolbar currency. */
  readonly balances: BalanceBook;

  constructor(readers: QuotaReader[], dataDir: string) {
    super();
    this.readers = readers;
    this.balances = new BalanceBook(dataDir);
    this.file = join(dataDir, "quotas.json");
    try {
      for (const r of JSON.parse(readFileSync(this.file, "utf8")) as QuotaReading[]) {
        if (r?.agent && Array.isArray(r.windows)) this.readings.set(r.agent, r);
      }
    } catch {} // no saved readings yet, or a bad file: start empty
  }

  list(): QuotaReading[] {
    return this.readers
      .map((r) => this.readings.get(r.agent))
      .filter((r): r is QuotaReading => !!r)
      .map((r) => this.balances.decorate(r));
  }

  /** An agent's usage windows as they were last read, for what waits on them (src/team-provider-stops.ts). Nothing is fetched. */
  windowsOf(agent: string): UsageWindow[] {
    return (this.readings.get(agent)?.windows ?? []).map((w) => ({ label: w.short, usedPercent: w.usedPercent, resetAt: w.resetAt }));
  }

  /** Reads every agent whose pace allows it; `force` reads any not read in the last minute. */
  async refresh(force = false) {
    const now = Date.now();
    await Promise.all(
      this.readers.map(async (reader) => {
        const since = now - (this.lastRead.get(reader.agent) ?? 0);
        if (this.running.has(reader.agent) || since < (force ? 60_000 : reader.everyMs)) return;
        this.running.add(reader.agent);
        this.lastRead.set(reader.agent, now);
        try {
          this.store(reader.agent, await reader.read());
        } catch (error) {
          this.store(reader.agent, { agent: reader.agent, windows: [], observedAt: null, source: "", error: String((error as Error)?.message ?? error) });
        } finally {
          this.running.delete(reader.agent);
        }
      }),
    );
  }

  /** Something the page shows changed outside a reading (a reference reset, the toolbar currency). */
  changed() {
    this.emit("change");
  }

  private store(agent: string, reading: QuotaReading | null) {
    const before = this.readings.get(agent);
    if (!reading) {
      if (!before) return;
      this.readings.delete(agent);
    } else if (reading.error && !reading.renewalPending && !reading.windows.length && !reading.balances && (before?.windows.length || before?.balances)) {
      // A failed read keeps the last windows. A pending renewal has no
      // account continuity and must replace the whole previous reading.
      this.readings.set(agent, { ...before, error: reading.error });
    } else {
      this.readings.set(agent, reading);
    }
    // What the reader itself returned, a failed read included, for whoever keeps their own record of it.
    if (reading) this.emit("reading", reading);
    const counted = reading ? this.balances.observe(reading) : false;
    if (JSON.stringify(before) === JSON.stringify(this.readings.get(agent))) {
      if (counted) this.emit("change");
      return;
    }
    try {
      writeJsonFile(this.file, [...this.readings.values()]);
    } catch {} // only the copy for the next start is lost; readings stay in memory
    this.emit("change");
  }
}

// --- helpers the readers share ---

const found = new Map<string, { path: string | null; retryAfter: number }>();

/** The full path of a command on PATH (an .exe first), or null. */
export function findExecutable(name: string): string | null {
  const hit = found.get(name);
  if (hit && (hit.path ? existsSync(hit.path) : Date.now() < hit.retryAfter)) return hit.path;
  let path: string | null = null;
  const run = spawnSync(process.platform === "win32" ? "where.exe" : "which", [process.platform === "win32" ? "$PATH:" + name : name], { encoding: "utf8" });
  if (run.status === 0) {
    const all = run.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    path = all.find((p) => /\.exe$/i.test(p)) ?? all.find((p) => /\.(cmd|bat)$/i.test(p)) ?? all[0] ?? null;
  }
  found.set(name, { path, retryAfter: Date.now() + 15_000 });
  return path;
}

export interface JsonProcess {
  send(message: unknown): void;
  /** The next JSON line that passes `want`, or null at the deadline or when the process ends. */
  next(want: (m: any) => boolean, deadline: number): Promise<any | null>;
  stderr(): string;
  close(): void;
}

/**
 * Starts a program that talks in JSON lines on stdin/stdout. `command` is the
 * executable and any leading arguments (tests pass [node, fake.mjs]).
 * Arguments must not need quoting: a .cmd runs through the shell.
 */
export function startJsonProcess(
  command: string[],
  args: string[],
  options: { env?: Record<string, string>; unset?: string[]; cwd?: string; inheritEnv?: boolean } = {},
): JsonProcess & { readonly pid: number | undefined; alive(): boolean; stopped: Promise<void>; launchedWith(executable: string, args: string[]): boolean } {
  const [exe, ...lead] = command;
  const shell = /\.(cmd|bat)$/i.test(exe);
  const env: NodeJS.ProcessEnv = { ...(options.inheritEnv === false ? {} : process.env), ...options.env };
  for (const name of options.unset ?? []) delete env[name];
  const child = spawn(shell ? `"${exe}"` : exe, [...lead, ...args], {
    env,
    cwd: options.cwd,
    shell,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const queue: any[] = [];
  let waiter: (() => void) | null = null;
  let ended = false;
  let buffer = "";
  let errText = "";
  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (!line.startsWith("{")) continue;
      try {
        queue.push(JSON.parse(line));
      } catch {} // not a message: app-server's own output
    }
    wake();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => {
    if (errText.length < 4000) errText += c;
  });
  const end = () => {
    ended = true;
    wake();
  };
  child.on("exit", end);
  child.on("error", (e) => {
    errText += String(e.message);
    end();
  });
  const stopped = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.stdin.on("error", () => {});
  return {
    pid: child.pid,
    launchedWith: (file, expected) =>
      !shell && child.spawnfile === file && child.spawnargs.length === expected.length + 1 && expected.every((arg, i) => child.spawnargs[i + 1] === arg),
    alive: () => !ended && child.exitCode === null && child.signalCode === null && child.stdin.writable,
    stopped,
    send(message) {
      if (!ended) child.stdin.write(JSON.stringify(message) + "\n");
    },
    async next(want, deadline) {
      for (;;) {
        while (queue.length) {
          const m = queue.shift();
          if (want(m)) return m;
        }
        if (ended || Date.now() >= deadline) return null;
        await new Promise<void>((ok) => {
          const timer = setTimeout(ok, Math.max(0, deadline - Date.now()));
          waiter = () => {
            clearTimeout(timer);
            ok();
          };
        });
      }
    },
    stderr: () => errText.trim(),
    close() {
      ended = true;
      try {
        child.stdin.end();
      } catch {} // already closed
      if (child.exitCode === null) {
        // A .cmd's shell may not pass the signal on: end the whole tree.
        if (process.platform === "win32" && child.pid) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else child.kill();
      }
    },
  };
}
