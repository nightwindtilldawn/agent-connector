// For failures that repeat on a timer (a write every half second, a read every
// tick): the first one goes to the log, the same one again doesn't, a
// different reason does, and so does the moment it works again. So a failure
// that leaves a card stale or a plugin unwatched is in engine.log once, not
// thousands of times, and not nowhere.
const failing = new Map<string, string>();

const reason = (error: unknown) => (error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.message) : String(error));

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
