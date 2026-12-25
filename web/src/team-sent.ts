// What the owner sent from the Team room, held outside every component. A message is still on its way when the owner
// goes to another page: its answer has to be recorded all the same, or the record says "sending" for ever and the
// composer never sends again. So the record and the browser's copy of it are changed here, by whoever is still
// listening or by nobody, and the composer only reads it (web/src/TeamComposer.tsx). The rules are in
// web/src/team-room.ts; this module adds the one thing they can't have: what is in flight in this page.
import { followed, readSent, type SentEvent, type SentMessage, sentStep, settled, writeSent } from "./team-room.ts";

type Kept = Pick<Storage, "getItem" | "setItem">;

export interface SentStoreDeps {
  /** The browser's storage, or undefined where it has none. */
  storage: () => Kept | undefined;
  /** The app's own delivery (api.reply) and its word on one (api.replyStatus). A status that isn't known is refused with `status: 404`. */
  reply: (session: string, text: string) => Promise<{ id: string }>;
  status: (session: string, id: string) => Promise<{ state: "waiting" | "taken" | "started" | "refused"; reason?: string }>;
  now?: () => number;
}

export interface SentStore {
  /** One project's record, the same list until something changes it. */
  read(project: string): readonly SentMessage[];
  subscribe(listener: () => void): () => void;
  /** Sends one message and records what became of it, whether or not anything still listens. True when the engine took it. */
  send(project: string, session: string, text: string): Promise<boolean>;
  /** Asks the engine once about each delivery that is still followed. True when one of them began. */
  check(project: string): Promise<boolean>;
  dismiss(project: string, id: string): void;
}

export function sentStore(deps: SentStoreDeps): SentStore {
  const records = new Map<string, readonly SentMessage[]>();
  /** The local ids of the messages this page is sending now: their answers are still awaited here. */
  const inFlight = new Set<string>();
  const checking = new Set<string>();
  const listeners = new Set<() => void>();
  const now = deps.now ?? Date.now;
  let made = 0;
  const read = (project: string): readonly SentMessage[] => {
    let have = records.get(project);
    if (!have) {
      // What an earlier page left as sending has nobody waiting for its answer: it is never shown as sending again.
      have = settled(readSent(deps.storage(), project), inFlight);
      records.set(project, have);
    }
    return have;
  };
  const apply = (project: string, e: SentEvent) => {
    const next = sentStep(read(project), e);
    records.set(project, next);
    writeSent(deps.storage(), project, next);
    for (const listener of [...listeners]) listener();
  };
  return {
    read,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async send(project, session, text) {
      const local = `local:${now()}:${++made}`;
      inFlight.add(local);
      apply(project, { type: "send", local, session, text, at: now() });
      try {
        const { id } = await deps.reply(session, text);
        apply(project, { type: "accepted", local, id });
        return true;
      } catch (error) {
        apply(project, {
          type: "failed",
          local,
          reason: error instanceof Error && error.message ? error.message : "Agent Connector didn't answer. It may not have been sent.",
        });
        return false;
      } finally {
        inFlight.delete(local);
      }
    },
    async check(project) {
      if (checking.has(project)) return false;
      checking.add(project);
      let began = false;
      try {
        for (const m of followed(read(project))) {
          try {
            const status = await deps.status(m.session, m.id);
            apply(project, { type: "status", id: m.id, state: status.state, reason: status.reason });
            if (status.state === "started") began = true;
          } catch (error) {
            // The engine says it knows no such delivery: it restarted, and nothing more will be said of it. Anything
            // else is one missed check, and the next one asks again.
            if ((error as { status?: unknown } | null)?.status === 404) apply(project, { type: "lost", id: m.id });
          }
        }
      } finally {
        checking.delete(project);
      }
      return began;
    },
    dismiss(project, id) {
      apply(project, { type: "dismiss", id });
    },
  };
}
