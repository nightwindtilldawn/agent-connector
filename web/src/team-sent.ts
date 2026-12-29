// What the owner sent from the Team room, held outside every component. A message is still on its way when the owner
// goes to another page: its answer has to be recorded all the same, or the record says "sending" for ever and the
// composer never sends again. So the record and the browser's copy of it are changed here, by whoever is still
// listening or by nobody, and the composer only reads it (web/src/TeamComposer.tsx). The rules are in
// web/src/team-room.ts; this module adds the one thing they can't have: what is in flight in this page.
//
// The browser's copy is every window's. This one never writes back a list it read earlier: each thing that happens to
// a message is applied to what the browser holds at that moment, by the message's id (`changeSent`), and what this
// window shows is what the browser then holds. What another window recorded meanwhile stays, and is shown here when
// the browser tells of it (`refresh`, its `storage` event) and whenever this window records something itself.
import { threadMessage } from "./team-thread.ts";
import {
  changeSent,
  type Direct,
  followed,
  type Leading,
  LOST_ANSWER,
  NOT_LEADING,
  type Outgoing,
  readSent,
  type SentEvent,
  type SentMessage,
  sentStep,
  settled,
  SLOW_ANSWER,
  UNREAD_ANSWER,
} from "./team-room.ts";

type Kept = Pick<Storage, "getItem" | "setItem">;

export interface SentStoreDeps {
  /** The browser's storage, or undefined where it has none. */
  storage: () => Kept | undefined;
  /**
   * The app's own delivery (api.reply) and its word on one (api.replyStatus). A request the engine answered with a
   * refusal rejects with that answer's `status` (400 to 499): only then is it known that nothing was sent. A status
   * that isn't known is refused with `status: 404`. `leading` goes with every message: as what the session is written
   * to, which the engine holds the message to. With `direct` the session is written to as itself: that goes to the
   * engine in place of `leading`, never beside it.
   */
  reply: (session: string, text: string, leading: Leading, direct?: Direct) => Promise<{ id: string }>;
  /**
   * Told when the engine refused a message because its session doesn't lead as the room said (`NOT_LEADING`): what
   * the room shows is behind, and has to be read again before anything else is sent by it.
   */
  outdated?: () => void;
  status: (session: string, id: string) => Promise<{ state: "waiting" | "taken" | "started" | "refused"; reason?: string }>;
  now?: () => number;
  /** How long a send's answer is waited for before the message is said to be of unknown outcome, and the composer is free again. */
  patience?: number;
  /** Calls `then` after `ms`, and answers what calls that off. The browser's timer where nothing is given. */
  after?: (ms: number, then: () => void) => () => void;
}

/** How long the engine is given to answer a send. It answers at once: it queues the message and says so. */
export const SEND_PATIENCE = 20_000;

/** Whether a failed request was answered by the engine with a refusal: the one failure after which nothing was sent for sure. */
const refused = (error: unknown): error is { status: number; message?: unknown; code?: unknown } => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500;
};

export interface SentStore {
  /** One project's record, the same list until something changes it. */
  read(project: string): readonly SentMessage[];
  subscribe(listener: () => void): () => void;
  /** Sends one message and records what became of it, whether or not anything still listens. True when the engine took it. */
  send(project: string, message: Outgoing): Promise<boolean>;
  /** Asks the engine once about each delivery that is still followed. True when one of them began. */
  check(project: string): Promise<boolean>;
  /** Takes one message out of the record, by its id, and no other: also none that another window recorded since. */
  dismiss(project: string, id: string): void;
  /** The browser's record was changed by another window (its `storage` event): what is shown is read again. */
  refresh(): void;
}

const alike = (a: readonly SentMessage[], b: readonly SentMessage[]): boolean =>
  a.length === b.length &&
  a.every((m, i) => {
    const o = b[i];
    return (
      m.stream === o.stream && m.id === o.id && m.state === o.state && m.reason === o.reason && m.text === o.text && m.session === o.session && m.at === o.at
    );
  });

export function sentStore(deps: SentStoreDeps): SentStore {
  /** What this window shows of each project it was asked about: the browser's record as it was last read here. */
  const records = new Map<string, readonly SentMessage[]>();
  /** Projects whose record the browser doesn't keep (no storage, or it is full): it lasts for the visit, here. */
  const visitOnly = new Set<string>();
  /** Two windows that send in the same millisecond still make two ids. */
  const mine = Math.random().toString(36).slice(2, 10);
  /** The local ids of the messages this page is sending now: their answers are still awaited here. */
  const inFlight = new Set<string>();
  const checking = new Set<string>();
  const listeners = new Set<() => void>();
  const now = deps.now ?? Date.now;
  const after =
    deps.after ??
    ((ms: number, then: () => void) => {
      const timer = setTimeout(then, ms);
      return () => clearTimeout(timer);
    });
  let made = 0;
  // What an earlier page left as sending has nobody waiting for its answer here: it is never shown as sending. That
  // is how it is shown, and never what is stored: the window that sends it records its answer itself.
  const shown = (kept: readonly SentMessage[]) => settled(kept, inFlight);
  const read = (project: string): readonly SentMessage[] => {
    let have = records.get(project);
    if (!have) {
      have = shown(readSent(deps.storage(), project));
      records.set(project, have);
    }
    return have;
  };
  const tell = () => {
    for (const listener of [...listeners]) listener();
  };
  /** Shows what the browser holds of a project now. True when that is something else than was shown. */
  const look = (project: string): boolean => {
    if (visitOnly.has(project)) return false;
    const next = shown(readSent(deps.storage(), project));
    const have = records.get(project);
    if (have && alike(have, next)) return false;
    records.set(project, next);
    return true;
  };
  const apply = (project: string, e: SentEvent) => {
    // Onto what the browser holds now, and never onto what this window read earlier.
    const kept = visitOnly.has(project) ? null : changeSent(deps.storage(), project, e);
    if (kept === null) visitOnly.add(project);
    records.set(project, kept === null ? sentStep(read(project), e) : shown(kept));
    tell();
  };
  return {
    read,
    refresh() {
      let changed = false;
      for (const project of [...records.keys()]) if (look(project)) changed = true;
      if (changed) tell();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async send(project, { session, text, leading, stream, direct, from, role, place }) {
      const local = `local:${now()}:${mine}:${++made}`;
      inFlight.add(local);
      apply(project, {
        type: "send",
        local,
        session,
        text,
        stream,
        from,
        role,
        place,
        // What the message says of itself, whole, in the one form it goes out with: sending it again and editing it are
        // held to this, and never to what stands when that is asked.
        ...(direct ? { direct } : "epoch" in leading ? { target: leading } : { leading }),
        at: now(),
      });
      // An answer that doesn't come is no reason to hold the composer for ever. The request stays out: if its answer
      // comes after all, the message gets it.
      const enough = after(deps.patience ?? SEND_PATIENCE, () => apply(project, { type: "unanswered", local, reason: SLOW_ANSWER }));
      try {
        // A thread code says to a leader which workstream a message is about. A session written to as itself gets the
        // owner's words and nothing else, and the engine holds the message to the session the owner chose.
        const id = direct
          ? (await deps.reply(session, text, leading, direct))?.id
          : (await deps.reply(session, stream ? await threadMessage(stream, text) : text, leading))?.id;
        // Taken, by the engine's own answer. Without the delivery's id nothing more can be asked about it.
        if (typeof id === "string" && id) apply(project, { type: "accepted", local, id });
        else apply(project, { type: "unanswered", local, reason: UNREAD_ANSWER });
        return true;
      } catch (error) {
        // Only the engine's own refusal says that nothing was sent. A request that failed any other way may have
        // reached it: the connection can break after the engine took the message, and before its answer was read.
        if (refused(error)) {
          apply(project, { type: "failed", local, reason: typeof error.message === "string" && error.message ? error.message : "Agent Connector refused it." });
          // The room was behind: it reads again, and until then nothing more is sent by what it shows.
          if (typeof error.code === "string" && NOT_LEADING.includes(error.code)) deps.outdated?.();
        } else apply(project, { type: "unanswered", local, reason: LOST_ANSWER });
        return false;
      } finally {
        enough();
        inFlight.delete(local);
      }
    },
    async check(project) {
      if (checking.has(project)) return false;
      checking.add(project);
      let began = false;
      try {
        // What another window recorded since counts: one it took out isn't asked about, one it sent is.
        if (look(project)) tell();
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
