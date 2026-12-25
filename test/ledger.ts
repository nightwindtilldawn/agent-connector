// A new ledger for a test. Building one runs every migration, a transaction each, and most store tests want one per
// test. The first one here is built by openDb as the engine builds it; the next are copies of that empty file.
// Tests of upgrades, of reopening a ledger or of its log use openDb itself.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb, type Db } from "../src/db.ts";

let empty: Buffer | undefined;

function emptyLedger(): Buffer {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-empty-ledger-"));
  try {
    const file = join(dir, "ledger.db");
    // Closing the only connection moves its log into the file.
    openDb(file).close();
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}

/** Creates the ledger at `file`, which must not exist yet, and opens it. The same as openDb(file), only sooner. */
export function freshLedger(file: string): Db {
  empty ??= emptyLedger();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, empty, { flag: "wx" });
  const db = openDb(file);
  // Each ledger is made with its own random key.
  db.exec("UPDATE knowledge_read_settings SET accounting_key = randomblob(32)");
  // No test cuts the power, so a write needn't wait for the disk.
  db.exec("PRAGMA synchronous = NORMAL");
  return db;
}
