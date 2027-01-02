// For failures that repeat on a timer (a write every half second, a read every
// tick): the first one goes to the log, the same one again doesn't, a
// different reason does, and so does the moment it works again. So a failure
// that leaves a card stale or a plugin unwatched is in engine.log once, not
// thousands of times, and not nowhere.
const failing = new Map<string, string>();

/** SQLite gives one code for everything, and says in words what it was: a full disk, a ledger another program holds. */
const reason = (error: unknown) => {
  if (!(error instanceof Error)) return String(error);
  const { code } = error as NodeJS.ErrnoException;
  return code && code !== "ERR_SQLITE_ERROR" ? code : error.message;
};

/** Logs `what` under `key` unless the same failure was the last thing logged for it. */
export function logOnce(key: string, what: string, error: unknown) {
  const why = reason(error);
  if (failing.get(key) === why) return;
  failing.set(key, why);
  console.error(`${what}: ${why}`);
}

/** After a failure under `key`, says it works again; otherwise nothing. */
export function recovered(key: string, what: string) {
  if (failing.delete(key)) console.log(what);
}

/**
 * `run` for a timer: a failure is logged once, and the next pass tries again. Without it, what fails on a timer ends the
 * whole engine, and with it the night of every session at work: a disk without space does that within seconds.
 */
export const steady = (key: string, what: string, run: () => void) => () => {
  try {
    run();
    recovered(key, `${what}: it works again`);
  } catch (error) {
    logOnce(key, `${what} failed`, error);
  }
};
