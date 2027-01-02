import { api, type PendingRequest, type QuotaReading, type Session } from "./api.ts";
import { bounded, watchKept } from "./watchQuery.ts";

interface StripData {
  sessions: Session[];
  requests: PendingRequest[];
  quotas: QuotaReading[] | null;
}

/** What the strip shows: the last reading, and whether a read after it failed. Null until something was read. */
export interface StripReading {
  data: StripData | null;
  stale: boolean;
}
export const NOT_READ: StripReading = { data: null, stale: false };

/**
 * The reading after one more read, or after one that failed or a lost connection (null). A failure keeps what was last
 * read and marks it: a strip that emptied itself would look like nothing waiting for the owner.
 */
export const readAfter = (last: StripReading, data: StripData | null): StripReading =>
  data ? { data, stale: false } : last.data ? { data: last.data, stale: true } : last;

/** Read immediately, then at most one request at a time. watchQuery keeps
 * one pending read through a burst and ignores late completions after close.
 * A read that fails, or isn't answered in time, is said (null) and read again
 * by itself. It marks no turn finished. */
export function stripReads(show: (data: StripData | null) => void) {
  const changes = new EventTarget();
  const close = watchKept(
    changes,
    async (signal) => {
      const allowances = bounded((own) => api.quotas(own), signal, 5_000).catch(() => null);
      const [sessions, requests, quotas] = await Promise.all([api.sessions(signal), api.requests(signal), allowances]);
      return { sessions, requests, quotas };
    },
    show,
    () => show(null),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    load() {
      // A burst shares the first change's deadline, even if changes never stop.
      timer ??= setTimeout(() => {
        timer = undefined;
        changes.dispatchEvent(new Event("change"));
      }, 250);
    },
    close() {
      clearTimeout(timer);
      close();
    },
  };
}
