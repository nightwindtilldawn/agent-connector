// Keeps every engine off a data folder while what is in it doesn't belong together (ADR 0010, decision 10).
//
// Every version since 5 December 2026 takes the lock `engine-lock.sqlite` before it opens the ledger, and ends when it
// can't. So the closed gate is that very file, with words in it instead of a database: whichever version is started, by
// whatever way, from whichever folder, it ends there. It holds without any program running, so a command that was
// killed, or a computer that lost its power, leaves the gate closed. This version reads the words and shows them.
import { closeSync, existsSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";

export const LOCK_FILE = "engine-lock.sqlite";
const BEGINS = "Agent Connector is not started on this data folder: ";
const BUSY = 5;
const NOT_A_DATABASE = 26;

/** Why no engine may start here, or null when one may. */
export function closed(dataDir: string): string | null {
  const file = join(dataDir, LOCK_FILE);
  const said = existsSync(file) ? readFileSync(file, "utf8") : "";
  return said.startsWith(BEGINS) ? said.trim() : null;
}

/** Whether an engine has the folder, also one that is still coming up and answers nobody yet. */
export function held(dataDir: string): boolean {
  const file = join(dataDir, LOCK_FILE);
  if (!existsSync(file)) return false;
  const lock = new DatabaseSync(file);
  try {
    lock.exec("BEGIN EXCLUSIVE; ROLLBACK");
    return false;
  } catch (error) {
    return (error as { errcode?: number }).errcode === BUSY;
  } finally {
    lock.close();
  }
}

/** Closes it. An engine that still runs has the lock: this waits for it a moment, and then throws. */
export async function close(dataDir: string, why: string): Promise<void> {
  const file = join(dataDir, LOCK_FILE);
  const words = `${BEGINS}${why}\n`;
  for (let tries = 0; ; tries++) {
    const lock = new DatabaseSync(file);
    try {
      lock.exec("BEGIN EXCLUSIVE");
      // Written while the lock is held, so no engine comes in between. The lock's own bytes lie far behind the words.
      write(file, words);
      break;
    } catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code === NOT_A_DATABASE && closed(dataDir)) {
        write(file, words);
        break;
      }
      if (code !== BUSY || tries >= 50) throw code === BUSY ? new Error("An engine still has the data folder.") : error;
    } finally {
      lock.close();
    }
    await wait(100);
  }
  if (!closed(dataDir)) throw new Error("The data folder couldn't be closed to engines.");
}

/** Opens it again. Whoever calls this has made sure that what is in the folder belongs together. */
export function open(dataDir: string): void {
  if (closed(dataDir)) write(join(dataDir, LOCK_FILE), "");
}

function write(path: string, text: string): void {
  const file = openSync(path, "r+");
  try {
    ftruncateSync(file, 0);
    writeSync(file, text, 0);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
