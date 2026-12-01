// Runtime evidence about which process is on the other end of a connection,
// and the processes above it (docs/stage-7-design.md §7.1). Windows only; on
// other systems every lookup answers "unknown", so callers fall back to
// asserted identity.
//
// Measured on the user's machine (2026-12-01): netstat answers in about 30 ms,
// the process table in about 0.5 s. Both run once per binding, never per call.
import { spawnSync } from "node:child_process";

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

/** Which process owns the client side of the connection; null when it can't be told. */
export function connectionOwner(clientPort: number, serverPort: number): number | null {
  if (process.platform !== "win32") return null;
  const r = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  return r.status === 0 ? ownerFromNetstat(r.stdout, clientPort, serverPort) : null;
}

/** Every process and its parent; empty when it can't be read. */
export function processTable(): Map<number, ProcessInfo> {
  if (process.platform !== "win32") return new Map();
  const script = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }';
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  return r.status === 0 ? parseProcessTable(r.stdout) : new Map();
}
