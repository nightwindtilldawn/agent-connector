import { api, type PendingRequest, type QuotaReading, type Session } from "./api.ts";

interface StripData {
  sessions: Session[];
  requests: PendingRequest[];
  quotas: QuotaReading[] | null;
}

/** A newer strip refresh supersedes all three parts of the previous read.
 * Even a response already on its way when aborted can't change the list or
 * become evidence of a finished turn. Null clears the list on a current error. */
export function stripReads(show: (data: StripData | null) => void) {
  let current: AbortController | undefined;
  return {
    async load() {
      current?.abort();
      current = new AbortController();
      const { signal } = current;
      try {
        const [sessions, requests, quotas] = await Promise.all([api.sessions(signal), api.requests(signal), api.quotas(signal).catch(() => null)]);
        if (!signal.aborted) show({ sessions, requests, quotas });
      } catch {
        if (!signal.aborted) show(null);
      }
    },
    close() {
      current?.abort();
    },
  };
}
