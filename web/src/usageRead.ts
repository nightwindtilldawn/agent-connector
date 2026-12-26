// Statistics and plan limits have independent reads. A retry goes to just
// that watcher, never to the engine-wide "change" bus.
import { useEffect, useState } from "react";
import { watchQuery } from "./watchQuery.ts";

type Read<T> = (signal: AbortSignal, refresh: boolean) => Promise<T>;
type RequestKind = "refresh" | "read" | null;

export interface UsageRead<T> {
  value: T | null;
  updatedAt: number | null;
  failure: { cause: unknown; refresh: boolean } | null;
  /** The first read or an explicit request. An automatic refresh with data
   * already visible should not flash a spinner on every engine event. */
  loading: boolean;
  /** Only an explicit request or recovery is announced, never each poll. */
  activity: "reading" | "updated" | null;
}

const initial: UsageRead<never> = { value: null, updatedAt: null, failure: null, loading: true, activity: null };

/** Keep the last successful value and time together. An engine event always
 * reads the cache, even one queued while refreshing providers explicitly. */
export function watchUsage<T>(changes: EventTarget, read: Read<T>, show: (state: UsageRead<T>) => void) {
  const local = new EventTarget();
  const notify = () => local.dispatchEvent(new Event("change"));
  changes.addEventListener("change", notify);
  let state: UsageRead<T> = initial;
  let requested: RequestKind = null;
  let queued: RequestKind = null;
  const publish = (next: UsageRead<T>) => {
    state = next;
    show(state);
  };
  const stop = watchQuery(
    local,
    (signal) => {
      requested = queued;
      queued = null;
      if (requested || state.value === null) publish({ ...state, loading: true, activity: requested ? "reading" : state.activity });
      return read(signal, requested === "refresh");
    },
    (value) => {
      const activity = requested || state.failure ? "updated" : state.activity;
      requested = null;
      publish({ value, updatedAt: Date.now(), failure: null, loading: false, activity });
    },
    (cause) => {
      const failure = { cause, refresh: requested === "refresh" };
      requested = null;
      publish({ ...state, failure, loading: false, activity: null });
    },
  );
  return {
    request(refreshProviders = false) {
      // A click during a background poll waits for it instead of being
      // dropped or changing the meaning of the response already in flight.
      if (state.loading || queued) return;
      queued = refreshProviders ? "refresh" : "read";
      notify();
    },
    stop() {
      changes.removeEventListener("change", notify);
      stop();
    },
  };
}

/** A stable read function identifies the scope. Check it during render, before
 * the old effect is cleaned up, so old totals can never take a new label. */
export function useUsage<T>(changes: EventTarget, read: Read<T>) {
  const [last, setLast] = useState<{ changes: EventTarget; read: Read<T>; state: UsageRead<T>; request: (refresh?: boolean) => void }>();
  useEffect(() => {
    const watcher = watchUsage(changes, read, (state) => setLast({ changes, read, state, request: (refresh) => watcher.request(refresh) }));
    return watcher.stop;
  }, [changes, read]);
  return last?.changes === changes && last.read === read ? { ...last.state, request: last.request } : { ...initial, request: undefined };
}
