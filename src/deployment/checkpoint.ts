// A checkpoint: a verified copy of what a version of the application can't make again by itself. The ledger is copied
// whole through SQLite, so it is one consistent state even while the engine writes. The settings, the keys and the
// clients' helpers are copied as files. A manifest names the digest of each, and the history keeps the manifest's own.
// Nothing here ever deletes a checkpoint or writes to what it copies.
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import type { Checkpoint, Version } from "./history.ts";
import { passes } from "./place.ts";

export const LEDGER = "ledger.db";
/** What an earlier version has no place for, beside the ledger (src/deployment/kept.ts). */
export const KEPT = "kept-records.db";
export const MANIFEST = "manifest.json";
export const isKey = (name: string) => ["agent-key", "workbench-key", "browser-session-generation"].includes(name);
/** Settings an engine reads, by their form, and its keys. `server.json` only describes the engine that runs. */
export const isSetting = (name: string) => (/\.json$/.test(name) && name !== "server.json") || isKey(name);
/** Folders kept with them: the clients' helpers, and the app's own window settings without its caches. */
const FOLDERS = ["antigravity-channel", "claude-channel", "deepseek-channel", "deepseek-plugin", "app"];
const CACHE = /Cache$|^lockfile$|^Singleton|^Crashpad$/i;
/** The app's own lock files, by their path. They are empty, locked until its last process has ended, and made again by it. */
const LOCKS = /^app\/(?:.+\/)?LOCK$/;
/** What it doesn't hold, on purpose, and why. The preview says so. */
export const LEFT_OUT: Readonly<Record<string, string>> = {
  snapshots: "What turns changed. It stays in place, and an earlier ledger only refers to what is there already.",
  development: "Trial merges and integrations. They can be made again.",
  backups: "The checkpoints themselves.",
};

/**
 * Removes something that was only prepared. Windows keeps a file while a program still reads it, a virus scanner too:
 * then it is left behind, which costs room and nothing else. Not `rmSync`: on Windows it gives up without waiting.
 */
export const scrap = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }).catch(() => {});

export interface Manifest {
  format: 1;
  id: string;
  at: number;
  version: Version;
  /** What ran it: the programs' versions, and the digest of the list of packages. */
  runtime: { node: string; electron: string | null; packages: string | null };
  ledger: { sha256: string; bytes: number; schema: number; rows: Record<string, number> };
  files: Record<string, { sha256: string; bytes: number }>;
  /** Names in the data folder that aren't in it. */
  leftOut: string[];
}

export async function shaOf(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** How long a ledger that another program has locked is waited for. It has it for a moment as it opens or closes it. */
export const LEDGER_MS = 5_000;
/** The same for a file that changes, or that another program has open: the app's last processes end a moment after it. */
const FILE_MS = 5_000;
/** Opens a ledger to read it, also one that is in use. */
export const reading = (file: string) => new DatabaseSync(file, { readOnly: true, timeout: LEDGER_MS });

/** A ledger's own facts. Throws when it isn't whole. */
export function inspect(file: string): { schema: number; rows: Record<string, number> } {
  const db = reading(file);
  try {
    const said = String(db.prepare("PRAGMA integrity_check").get()?.integrity_check);
    if (said !== "ok") throw new Error(`The ledger isn't whole: ${said.split("\n")[0]}`);
    const broken = db.prepare("PRAGMA foreign_key_check").all().length;
    if (broken) throw new Error(`The ledger has ${broken} references to rows that aren't there.`);
    const rows: Record<string, number> = {};
    for (const name of tablesOf(db)) rows[name] = Number(db.prepare(`SELECT count(*) AS n FROM ${quote(name)}`).get()?.n);
    return { schema: Number(db.prepare("PRAGMA user_version").get()?.user_version), rows };
  } finally {
    db.close();
  }
}
export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** The ledger's tables: not SQLite's own, and not the parts of a virtual one. */
export const tablesOf = (db: DatabaseSync, schema = "main") =>
  (
    db
      .prepare(
        `SELECT name FROM ${schema}.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name`,
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);

export const schemaOf = (file: string): number | null => {
  if (!existsSync(file)) return null;
  const db = reading(file);
  try {
    return Number(db.prepare("PRAGMA user_version").get()?.user_version);
  } finally {
    db.close();
  }
};

/** A whole single-file copy of a ledger, whatever is being written to it. */
export async function copyLedger(from: string, to: string): Promise<void> {
  const db = reading(from);
  try {
    await backup(db, to, { rate: 4096 });
  } finally {
    db.close();
  }
}

/** Every file of the data folder a checkpoint holds, by its path there. */
export function kept(dataDir: string): string[] {
  const out = readdirSync(dataDir).filter((f) => (isSetting(f) || f === KEPT) && statSync(join(dataDir, f)).isFile());
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      // A link leads out of the data folder: what is there isn't the application's.
      if (CACHE.test(entry.name) || lstatSync(path).isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(relative(dataDir, path));
    }
  };
  for (const f of FOLDERS) if (existsSync(join(dataDir, f))) walk(join(dataDir, f));
  return out
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => !LOCKS.test(f))
    .sort();
}

/** Room for what a run writes: a checkpoint and the ledger that is prepared, and as much again to spare. Null when there is enough, else what is missing. */
export function room(dataDir: string): string | null {
  const size = (f: string) => (existsSync(join(dataDir, f)) ? statSync(join(dataDir, f)).size : 0);
  const files = kept(dataDir).reduce((n, f) => n + size(f), 0);
  const need = 4 * (size(LEDGER) + size(`${LEDGER}-wal`)) + 2 * files + 200 * 1024 * 1024;
  const { bavail, bsize } = statfsSync(dataDir);
  const free = bavail * bsize;
  return free >= need ? null : `${Math.ceil((need - free) / 1024 / 1024)} MB more free space is needed on the data folder's drive.`;
}

/**
 * Makes one in a new folder and reads it back. `runtime` is what the version ran on. A file that changes while it is
 * copied is copied again: a running engine rewrites some. The manifest is written last, so a folder without one is no checkpoint.
 */
export async function takeCheckpoint(from: {
  dataDir: string;
  into: string;
  version: Version;
  runtime: Manifest["runtime"];
  now?: number;
}): Promise<Checkpoint & { manifest: Manifest }> {
  const { dataDir, into, version } = from;
  const id = `cp-${randomUUID().slice(0, 12)}`;
  const folder = join(into, id);
  mkdirSync(join(folder, "files"), { recursive: true });
  await copyLedger(join(dataDir, LEDGER), join(folder, LEDGER));
  const facts = inspect(join(folder, LEDGER));
  const files: Manifest["files"] = {};
  for (const path of kept(dataDir)) {
    const [source, to] = [join(dataDir, path), join(folder, "files", path)];
    mkdirSync(dirname(to), { recursive: true });
    for (const end = Date.now() + FILE_MS; ; await wait(100)) {
      let wrong = `${path} keeps changing while it is copied.`;
      try {
        const before = await shaOf(source);
        copyFileSync(source, to);
        if ((await shaOf(to)) === before) {
          files[path] = { sha256: before, bytes: statSync(to).size };
          break;
        }
      } catch (error) {
        if (!existsSync(source)) break; // gone since it was listed
        wrong = `${path} can't be copied. (${(error as Error).message})`;
        if (!passes(error)) throw new Error(wrong);
      }
      if (Date.now() > end) throw new Error(wrong);
    }
  }
  const at = from.now ?? Date.now();
  const manifest: Manifest = {
    ...{ format: 1, id, at, version: { ...version, schema: facts.schema }, runtime: from.runtime, files },
    ledger: { sha256: await shaOf(join(folder, LEDGER)), bytes: statSync(join(folder, LEDGER)).size, ...facts },
    leftOut: readdirSync(dataDir).filter(
      (f) => !isSetting(f) && f !== KEPT && !FOLDERS.includes(f) && !f.startsWith(LEDGER) && !/^(engine-lock|server\.json|.*\.log)/.test(f),
    ),
  };
  const text = `${JSON.stringify(manifest, null, 1)}\n`;
  writeFileSync(join(folder, MANIFEST), text, { flag: "wx" });
  const checkpoint = {
    ...{ id, folder, version: manifest.version, digest: createHash("sha256").update(text).digest("hex"), files: Object.keys(files).length, at },
    ...{ bytes: manifest.ledger.bytes + Object.values(files).reduce((n, f) => n + f.bytes, 0), verifiedAt: null, problem: null },
  };
  const problem = await verifyCheckpoint(checkpoint);
  if (problem) throw new Error(`The checkpoint can't be used: ${problem}`);
  return { ...checkpoint, manifest };
}

export function manifestOf(checkpoint: Pick<Checkpoint, "folder" | "digest">): Manifest {
  const text = readFileSync(join(checkpoint.folder, MANIFEST), "utf8");
  if (createHash("sha256").update(text).digest("hex") !== checkpoint.digest) throw new Error("Its manifest isn't the one on record.");
  return JSON.parse(text) as Manifest;
}

/** Reads the whole checkpoint again. Null when all of it is as it was made, else what isn't. */
export async function verifyCheckpoint(checkpoint: Pick<Checkpoint, "folder" | "digest">): Promise<string | null> {
  try {
    const m = manifestOf(checkpoint);
    const ledger = join(checkpoint.folder, LEDGER);
    if ((await shaOf(ledger)) !== m.ledger.sha256) return "Its ledger isn't the one that was copied.";
    const facts = inspect(ledger);
    if (facts.schema !== m.ledger.schema) return "Its ledger has another schema than on record.";
    const odd = Object.keys(m.ledger.rows).find((t) => facts.rows[t] !== m.ledger.rows[t]);
    if (odd) return `Its table ${odd} has other rows than on record.`;
    for (const [path, { sha256 }] of Object.entries(m.files)) {
      const file = join(checkpoint.folder, "files", path);
      if (!existsSync(file)) return `Its file ${path} is gone.`;
      if ((await shaOf(file)) !== sha256) return `Its file ${path} was changed.`;
    }
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}
