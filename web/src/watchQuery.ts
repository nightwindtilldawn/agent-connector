/** Load now and on engine changes. A slow read finishes before the next one
 * starts. Leaving the selection cancels the read and ignores any late result. */
export function watchQuery<T>(changes: EventTarget, read: (signal: AbortSignal) => Promise<T>, show: (result: T) => void, failed?: (error: unknown) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let busy = false;
  let again = false;
  async function refresh() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    do {
      again = false;
      try {
        const result = await read(signal);
        if (!signal.aborted) show(result);
      } catch (error) {
        if (!signal.aborted) failed?.(error);
      }
    } while (again && !signal.aborted);
    busy = false;
  }
  changes.addEventListener("change", refresh);
  refresh();
  return () => {
    changes.removeEventListener("change", refresh);
    controller.abort();
  };
}

/** How long one read is waited for where it isn't said otherwise. One that takes longer counts as not answered. */
export const READ_PATIENCE = 15_000;
/** How often something that couldn't be read is read again by itself, until it is. */
export const STALE_RETRY = 5_000;
export const NO_ANSWER = "Agent Connector didn't answer in time.";

/**
 * One read that always ends: with its answer, when its reader goes (`signal`), or as a failure once `patience` has
 * passed. An endpoint that hangs is then a failed read, and the next one can begin. The request is cancelled as well,
 * so that it holds no connection the other reads need.
 */
export async function bounded<T>(read: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, patience = READ_PATIENCE): Promise<T> {
  const own = new AbortController();
  let end = (_: unknown) => {};
  const ended = new Promise<never>((_, reject) => {
    end = reject;
  });
  // Nobody may be waiting for it any more when it ends.
  ended.catch(() => {});
  const stop = (why: unknown) => {
    end(why);
    own.abort(why);
  };
  const left = () => stop(signal?.reason);
  const timer = setTimeout(() => stop(new Error(NO_ANSWER)), patience);
  signal?.addEventListener("abort", left);
  if (signal?.aborted) left();
  try {
    return await Promise.race([read(own.signal), ended]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", left);
  }
}

/** Asks again every STALE_RETRY, until what this returns is called: while the last read of something wasn't answered. */
export function askAgain(again: () => void): () => void {
  const timer = setInterval(again, STALE_RETRY);
  return () => clearInterval(timer);
}

/**
 * watchQuery for what a page goes on showing when one read of it fails: no read of it hangs (`bounded`), and while the
 * last one failed it is read again by itself, whether or not the engine says that something changed.
 */
export function watchKept<T>(
  changes: EventTarget,
  read: (signal: AbortSignal) => Promise<T>,
  show: (result: T) => void,
  failed: (error: unknown) => void,
  patience = READ_PATIENCE,
) {
  // Its own: what is read again after a failure is this, and nothing else that watches `changes`.
  const own = new EventTarget();
  const again = () => void own.dispatchEvent(new Event("change"));
  let rest: (() => void) | undefined;
  changes.addEventListener("change", again);
  const stop = watchQuery(
    own,
    (signal) => bounded(read, signal, patience),
    (result) => {
      rest?.();
      rest = undefined;
      show(result);
    },
    (error) => {
      rest ??= askAgain(again);
      failed(error);
    },
  );
  return () => {
    changes.removeEventListener("change", again);
    rest?.();
    stop();
  };
}
