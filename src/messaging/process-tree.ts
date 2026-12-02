// Runtime evidence about which process is on the other end of a connection,
// and the processes above it (docs/stage-7-design.md §7.1). Windows only; on
// other systems every lookup answers "unknown", so callers fall back to
// asserted identity.
//
// Measured on the user's machine (2026-12-02): netstat answers in about 20 ms,
// the process table in about 0.4 s. Both run once per binding, never per call,
// and never block the engine: they run as child processes in the background,
// one read of each at a time, and binds waiting at once share a read (see
// FreshRead). A read that fails or times out is "unavailable", never an empty
// answer, so it can't be mistaken for "no Claude Code above the caller".
import { execFile } from "node:child_process";

export interface ProcessInfo {
  parent: number;
  name: string;
}

/** The process that owns the client side of a loopback TCP connection, from `netstat -ano` output. */
export function ownerFromNetstat(output: string, clientPort: number, serverPort: number): number | null {
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // Proto  Local Address  Foreign Address  State  PID
    if (parts[0] !== "TCP" || parts.length < 5) continue;
    const local = parts[1];
    const foreign = parts[2];
    if (portOf(local) === clientPort && portOf(foreign) === serverPort && isLoopback(local) && isLoopback(foreign)) {
      const pid = Number(parts[parts.length - 1]);
      return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    }
  }
  return null;
}

const portOf = (address: string) => Number(address.slice(address.lastIndexOf(":") + 1));
const isLoopback = (address: string) => address.startsWith("127.0.0.1:") || address.startsWith("[::1]:");

/** Parses "<pid> <parent pid> <name>" lines. */
export function parseProcessTable(output: string): Map<number, ProcessInfo> {
  const table = new Map<number, ProcessInfo>();
  for (const line of output.split(/\r?\n/)) {
    const m = /^(\d+) (\d+) (.*)$/.exec(line.trim());
    if (m) table.set(Number(m[1]), { parent: Number(m[2]), name: m[3] });
  }
  return table;
}

/** A process and the ones above it, nearest first, at most `limit` deep; stops at a loop or a missing parent. */
export function ancestry(pid: number, table: Map<number, ProcessInfo>, limit = 32): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (let p: number | undefined = pid; p !== undefined && p > 0 && !seen.has(p) && out.length < limit; p = table.get(p)?.parent) {
    seen.add(p);
    out.push(p);
    if (!table.has(p)) break;
  }
  return out;
}

/**
 * One read at a time, shared by everyone waiting, and always fresh: a caller joins only a read that starts after
 * it asked (a read already running when it asked might predate the connection it needs), so at most one read runs
 * and at most one waits.
 */
export class FreshRead<T> {
  private readonly read: () => Promise<T>;
  private running: Promise<T> | null = null;
  private waiting: Promise<T> | null = null;

  constructor(read: () => Promise<T>) {
    this.read = read;
  }

  get(): Promise<T> {
    if (this.waiting) return this.waiting;
    if (!this.running) return this.start();
    const after = this.running.then(
      () => undefined,
      () => undefined,
    );
    this.waiting = after.then(() => {
      this.waiting = null;
      return this.start();
    });
    return this.waiting;
  }

  private start(): Promise<T> {
    const p = this.read().finally(() => {
      if (this.running === p) this.running = null;
    });
    this.running = p;
    return p;
  }
}

/** A child process's output; null when it failed to start, timed out or exited with an error. */
function run(file: string, args: string[], timeout: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: "utf8", windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout));
  });
}

const netstat = new FreshRead(() => run("netstat", ["-ano", "-p", "TCP"], 5000));
const table = new FreshRead(() =>
  run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }'],
    15000,
  ),
);

/**
 * The connection's owner: its pid; null when netstat ran and no process owns the connection; "unavailable" when the
 * lookup failed now; "unsupported" where it can't run at all (not Windows).
 */
export type OwnerLookup = number | null | "unavailable" | "unsupported";

/** The connection's owner without blocking (see OwnerLookup). */
export async function connectionOwnerAsync(clientPort: number, serverPort: number): Promise<OwnerLookup> {
  if (process.platform !== "win32") return "unsupported";
  const out = await netstat.get();
  return out === null ? "unavailable" : ownerFromNetstat(out, clientPort, serverPort);
}

/** Every process and its parent without blocking: empty when not on Windows, null when the read failed now. */
export async function processTableAsync(): Promise<Map<number, ProcessInfo> | null> {
  if (process.platform !== "win32") return new Map();
  const out = await table.get();
  return out === null ? null : parseProcessTable(out);
}
