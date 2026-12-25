// One synchronous piece of work in one transaction of the ledger: committed when it returns, undone when it throws.
// Neither may be called inside a transaction already open; SQLite refuses to begin a second one.
import type { Db } from "./db.ts";

/** Takes the write lock at the start, so nothing `run` reads can change before it writes. */
export const writeTransaction = <T>(db: Db, run: () => T): T => within(db, "BEGIN IMMEDIATE", run);

/** Everything `run` reads is one consistent view of the ledger, and no write lock is taken. */
export const readTransaction = <T>(db: Db, run: () => T): T => within(db, "BEGIN", run);

function within<T>(db: Db, begin: string, run: () => T): T {
  db.exec(begin);
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    // After some failures SQLite has already rolled back: rolling back again would throw, and hide the reason.
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
