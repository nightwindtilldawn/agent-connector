// One synchronous piece of work in one transaction of the ledger: committed when it returns, undone when it throws.
// Neither may be called inside a transaction already open; SQLite refuses to begin a second one.
import type { Db } from "./db.ts";

/** Takes the write lock at the start, so nothing `run` reads can change before it writes. */
export const writeTransaction = <T>(db: Db, run: () => T): T => within(db, "BEGIN IMMEDIATE", run);

/** Everything `run` reads is one consistent view of the ledger, and no write lock is taken. */
export const readTransaction = <T>(db: Db, run: () => T): T => within(db, "BEGIN", run);

// What a ledger's owner of that knowledge must take in before a write on it is decided (ADR 0007, "Asked first"): one
// per ledger, set by the module that knows what is on its way (src/working-claims.ts). Kept here, so a module that
// begins a write of its own needs no wiring to it.
const asks = new WeakMap<Db, () => void>();

/** Sets what `askFirst` asks for this ledger. The function never throws, and does nothing while it runs already. */
export const askBefore = (db: Db, ask: () => void): void => void asks.set(db, ask);

/**
 * Called right before a module begins a write transaction of its own in which a run's tasks may be advanced. Inside a
 * transaction already open it does nothing: whoever began that one asked.
 */
export const askFirst = (db: Db): void => {
  if (!db.isTransaction && !quiet.has(db)) asks.get(db)?.();
};

/** The ledgers on which one decision is being made now: what it goes by was asked at its start. */
const quiet = new WeakSet<Db>();

/** Runs `decide` with no asking on this ledger. Synchronous: nothing else runs meanwhile. */
function asked<T>(db: Db, decide: () => T): T {
  if (quiet.has(db)) return decide();
  quiet.add(db);
  try {
    return decide();
  } finally {
    quiet.delete(db);
  }
}

/**
 * One decision made of several transactions goes by one asking: asks, then runs `decide` with no further asking. So
 * what a later part of it learns can't differ from what an earlier part was decided by, such as the last look before a
 * handoff, where a wake-up's causes are checked and then its turn is reserved.
 */
export function askedOnce<T>(db: Db, decide: () => T): T {
  askFirst(db);
  return asked(db, decide);
}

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
