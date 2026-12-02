// server.json in the data folder: how the hooks and plugins find this run of
// the engine (its port, the hook key, its process id). It holds no workbench
// credential: every agent can read it; the instance id is public, unique per run, not a secret (docs/stage-7-design.md §7.11). Written once the port is
// bound, and removed on the way out only by the engine that wrote it: a second
// engine that fails to start, or one stopping after another took over, must
// never take away the running engine's file. Without that file the hooks take
// the engine as stopped and let each agent ask in its own window.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { alive } from "./live.ts";

export interface ServerInfo {
  port: number;
  /** Lets a permission hook submit a request; nothing else. New each run. */
  hookKey: string;
  pid: number;
  /** Random, new each run: the app's bearer is derived from it, so a bearer never outlives its run (pids get reused). */
  instance: string;
}

export const serverFilePath = (dataDir: string) => join(dataDir, "server.json");

/** The file's contents, or null when there is none or it can't be read. */
export function readServerFile(dataDir: string): ServerInfo | null {
  try {
    const v = JSON.parse(readFileSync(serverFilePath(dataDir), "utf8"));
    return typeof v?.port === "number" && typeof v?.hookKey === "string" && typeof v?.pid === "number" && typeof v?.instance === "string" ? v : null;
  } catch {
    return null; // not there, or not ours to read
  }
}

/** Writes the file whole (a hook reading it never sees half of it). */
export function publishServerFile(dataDir: string, info: ServerInfo) {
  mkdirSync(dataDir, { recursive: true });
  const file = serverFilePath(dataDir);
  const temp = `${file}.${info.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(info));
  try {
    renameSync(temp, file);
  } catch {
    // Windows refuses the rename while a hook has the file open: write in place.
    writeFileSync(file, JSON.stringify(info));
    rmSync(temp, { force: true });
  }
}

/** Removes the file only if this process wrote it; says whether it did. */
export function removeServerFile(dataDir: string, pid = process.pid): boolean {
  if (readServerFile(dataDir)?.pid !== pid) return false;
  rmSync(serverFilePath(dataDir), { force: true });
  return true;
}

/** The engine already running from this data folder, if its file names a live process. */
export function runningEngine(dataDir: string): ServerInfo | null {
  const info = readServerFile(dataDir);
  return info && info.pid !== process.pid && alive(info.pid) ? info : null;
}
