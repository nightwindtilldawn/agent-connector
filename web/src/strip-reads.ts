import { api, type PendingRequest, type QuotaReading, type Session } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

interface StripData {
  sessions: Session[];
  requests: PendingRequest[];
  quotas: QuotaReading[] | null;
}

/** Read immediately, then at most one request at a time. watchQuery keeps
 * one pending read through a burst and ignores late completions after close.
 * A current failure clears the strip without marking any turn finished. */
export function stripReads(show: (data: StripData | null) => void) {
  const changes = new EventTarget();
  const close = watchQuery(
    changes,
    async (signal) => {
      const [sessions, requests, quotas] = await Promise.all([api.sessions(signal), api.requests(signal), api.quotas(signal).catch(() => null)]);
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
