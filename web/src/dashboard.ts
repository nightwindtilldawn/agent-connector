// What the app's shell draws by, each read on its own: the sessions and the approvals that wait, and beside them
// today's figures, the hooks' state and the messages held for the owner. They were one read once, and one of them that
// failed or hung kept the sessions and the approvals from being updated. Nothing of the page is in here, so a test can
// fail and hang each of them.
import { api, type HeldMessage, type Hooks, type PendingRequest, type Session, type Summary } from "./api.ts";
import type { contactSignals } from "./heldContacts.ts";
import { READ_PATIENCE, watchKept } from "./watchQuery.ts";

export interface DashboardShown {
  sessions: (sessions: Session[]) => void;
  requests: (requests: PendingRequest[]) => void;
  today: (summary: Summary) => void;
  hooks: (hooks: Hooks) => void;
  /** `arrivals`: the first contacts that were signalled before this read began, which it therefore accounts for. */
  held: (held: HeldMessage[], arrivals: string[]) => void;
  /**
   * Whether the engine can be reached, by the reads nothing can be told without: the sessions and the approvals. The
   * others leave what was last read and are read again by themselves.
   */
  reached: (reached: boolean) => void;
  /** Whether the messages that wait for the owner could be read: where not, one may wait that isn't shown. */
  heldRead: (read: boolean) => void;
}

/** Reads each of them now, on every change and again after a failure, until what this returns is called. */
export function watchDashboard(
  changes: EventTarget,
  signals: ReturnType<typeof contactSignals>,
  since: () => number,
  show: DashboardShown,
  patience = READ_PATIENCE,
): () => void {
  const missing = new Set<string>();
  const critical = (name: string, read: boolean) => {
    if (read) missing.delete(name);
    else missing.add(name);
    show.reached(missing.size === 0);
  };
  const needed = <T>(name: string, read: (signal: AbortSignal) => Promise<T>, shown: (result: T) => void) =>
    watchKept(
      changes,
      read,
      (result) => {
        shown(result);
        critical(name, true);
      },
      () => critical(name, false),
      patience,
    );
  const beside = <T>(read: (signal: AbortSignal) => Promise<T>, shown: (result: T) => void, failed = () => {}) =>
    watchKept(changes, read, shown, failed, patience);
  const stops = [
    needed("sessions", (signal) => api.sessions(signal), show.sessions),
    needed("requests", (signal) => api.requests(signal), show.requests),
    beside((signal) => api.summary(since(), signal), show.today),
    beside((signal) => api.hooks(signal), show.hooks),
    beside(
      async (signal) => {
        // Taken before the request goes: an arrival signalled while it is on its way isn't accounted for by its answer.
        const arrivals = signals.snapshot();
        return { arrivals, held: await api.held(signal) };
      },
      ({ arrivals, held }) => {
        signals.acknowledge(arrivals);
        show.held(held, arrivals);
        show.heldRead(true);
      },
      () => show.heldRead(false),
    ),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
