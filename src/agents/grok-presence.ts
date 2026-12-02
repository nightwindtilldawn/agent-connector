import { execFile } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, delimiter } from "node:path";
import { promisify } from "node:util";

export const grokSessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
interface GrokRow {
  pid: number;
  workspace: string;
  opened: number;
}
export function grokRows(home: string): Map<string, GrokRow> {
  const result = new Map<string, GrokRow>();
  const duplicate = new Set<string>();
  const fd = openSync(join(home, "active_sessions.json"), "r");
  try {
    const size = fstatSync(fd).size;
    if (size > 1024 * 1024) throw Error("Registry exceeds size limit");
    const buffer = Buffer.alloc(size);
    if (readSync(fd, buffer, 0, size, 0) !== size) throw Error("Incomplete registry read");
    const rows = JSON.parse(buffer.toString());
    if (!Array.isArray(rows) || rows.length > 4096) throw Error("Invalid Grok registry");
    for (const row of rows) {
      if (!row || typeof row.session_id !== "string" || !grokSessionId.test(row.session_id)) continue;
      if (result.has(row.session_id)) duplicate.add(row.session_id);
      if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || typeof row.cwd !== "string" || !isAbsolute(row.cwd)) continue;
      const opened = Date.parse(row.opened_at);
      if (Number.isFinite(opened)) result.set(row.session_id, { pid: row.pid, workspace: row.cwd, opened });
    }
    for (const id of duplicate) result.delete(id);
    return result;
  } finally {
    closeSync(fd);
  }
}

const run = promisify(execFile);
export function grokExecutable(explicit = process.env.AGENT_CONNECTOR_GROK_EXE, path = process.env.PATH ?? "") {
  const candidates = explicit
    ? [explicit]
    : path
        .split(delimiter)
        .filter(isAbsolute)
        .map((dir) => join(dir, "grok.exe"));
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      return realpathSync.native(candidate).toLowerCase();
    } catch {}
  }
  throw Error("Configure AGENT_CONNECTOR_GROK_EXE with the installed executable's absolute path.");
}
export async function grokProcessStarts(pids: number[], _home: string) {
  const result = new Map<number, number>();
  if (process.platform !== "win32" || !pids.length || pids.length > 256 || pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) return result;
  const cmd = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object {try { [Console]::WriteLine(("{0}|{1}|{2}" -f $_.Id,([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds(),$_.Path)) } catch {throw}}`;
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, timeout: 2500, maxBuffer: 131072 });
  const expected = grokExecutable();
  for (const line of stdout.trim().split(/\r?\n/).filter(Boolean)) {
    const [pid, ms, image] = line.split("|");
    if (!image) throw Error("Process image unavailable");
    if (realpathSync.native(image).toLowerCase() === expected && Number.isFinite(Number(ms))) result.set(Number(pid), Number(ms));
  }
  return result;
}
export function sameGrokProcess(start: number | undefined, opened: number) {
  return start !== undefined && start > 0 && start <= opened;
}
