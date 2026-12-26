// What a ledger holds right after each of its transactions is committed: what an engine that stopped at that moment
// would leave behind. Two things are written "in one transaction" only if no commit falls between them, whatever the
// clock says of them: a test clock stands still, and two transactions in one millisecond have the same time.
import { DatabaseSync } from "node:sqlite";

/** Calls `see` right after each transaction of this ledger is committed, with nothing of the next one begun. Returns what ends that. */
export function atCommits(db: DatabaseSync, see: () => void): () => void {
  const { exec } = DatabaseSync.prototype;
  const watched = db as { exec?: DatabaseSync["exec"] };
  watched.exec = (sql) => {
    const inside = db.isTransaction;
    exec.call(db, sql);
    if (inside && !db.isTransaction && /^\s*(COMMIT|END)/i.test(sql)) see();
  };
  return () => {
    delete watched.exec;
  };
}

/**
 * The working-state events of a ledger, by the transaction each was committed in. `together(a, b)`: no commit falls
 * between the two events with these numbers (`seq`), so a stop finds both or neither.
 */
export function eventCommits(db: DatabaseSync) {
  const last = () => Number((db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM work_events").get() as { seq: number }).seq);
  const ends: number[] = [];
  const stop = atCommits(db, () => {
    const seq = last();
    if (seq !== ends.at(-1)) ends.push(seq);
  });
  return {
    stop,
    together: (a: number, b: number) => !ends.some((end) => Math.min(a, b) <= end && end < Math.max(a, b)),
  };
}
