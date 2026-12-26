import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, delimiter } from "node:path";

export const grokSessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
interface GrokRow {
  pid: number;
  workspace: string;
  opened: number;
}
/** The open sessions Grok lists, each with its process. One listed twice, or not understood, is left out. */
export function grokRows(home: string): Map<string, GrokRow> {
  const result = new Map<string, GrokRow>();
  const seen = new Set<string>();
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
      if (seen.has(row.session_id)) duplicate.add(row.session_id);
      seen.add(row.session_id);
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
      return realpathSync.native(candidate);
    } catch {}
  }
  throw Error("Configure AGENT_CONNECTOR_GROK_EXE with the installed executable's absolute path.");
}
