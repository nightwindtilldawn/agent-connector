// What the Team room knows for the whole window, held outside every component: how current it is, the one change
// that is under way, why a change wasn't made, and a workstream that is being created. The room is taken off the page
// and drawn again whenever the owner looks at another project or at another view. A change sent before that is still
// on its way after it, and its answer comes to nobody if a component kept it: the page drawn next would begin as if
// nothing had happened, and send by what it read of the state from before the change. So all of it is kept here, as
// what was sent is (web/src/team-sent.ts), and the page only reads it. The rules are in web/src/team-room.ts and
// web/src/team-sending.ts; this module adds the one thing they can't have: what goes on in this window.
import type { TeamAction } from "./team-contract.ts";
import {
  CURRENT,
  type Currency,
  type CurrencyEvent,
  currencyStep,
  type Fresh,
  freshOf,
  type Making,
  makeStream,
  NOT_CURRENT,
  NOT_MAKING,
} from "./team-room.ts";
import { IDLE, oneAtATime, type Sending, whenCurrent } from "./team-sending.ts";
import { act, type TeamResult } from "./team-source.ts";

/** The reads of one drawing of the room, from when it is drawn (`open`) until it is taken off the page (`close`). */
export interface PageReads {
  /**
   * A read begins now. What is returned is told once, when the read was answered (true) or wasn't (false). Told
   * after the page was closed, or after the room was drawn again, it counts for nothing: nothing shows that answer.
   */
  begin(): (answered: boolean) => void;
  close(): void;
}

export interface RoomWindow {
  /** Called after anything here changed. */
  subscribe(listener: () => void): () => void;
  /** How current the room is. The same object until it changes. */
  currency(): Currency;
  fresh(): Fresh;
  /**
   * Called when what any page read before may be old: a change of this window's was answered, or the engine said the
   * page was out of date. Whoever shows the team reads it again.
   */
  onOutdated(listener: () => void): () => void;
  /** The engine refused something because what the page showed was no longer so. */
  outdated(): void;
  /** The room is drawn: it shows nothing that was read yet. One page at a time is open. */
  open(): PageReads;
  /** A project's change that is under way, and the changes that weren't made, with why. The same object until it changes. */
  sending(project: string): Sending;
  /** One change at a time in a project, and none anywhere by data that isn't current. Resolves true when the engine made it. */
  press(project: string, id: string, action: TeamAction): Promise<boolean>;
  /** The owner has read why. */
  dismiss(project: string, id: string): void;
  /** How the creation of a workstream stands in a project. The same object until it changes. */
  making(project: string): Making;
  /** Creates one, unless one is being created there already. Resolves true when it exists. */
  make(project: string, typed: string, create: (name: string) => Promise<void>): Promise<boolean>;
  /** The owner has read why the last one wasn't created. */
  madeKnown(project: string): void;
}

/** `act` makes one change in the engine (web/src/team-source.ts). */
export function roomWindow(act: (action: TeamAction) => Promise<TeamResult>): RoomWindow {
  let currency = CURRENT;
  const listeners = new Set<() => void>();
  const outdated = new Set<() => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  const tell = (e: CurrencyEvent) => {
    const next = currencyStep(currency, e);
    if (next === currency) return;
    currency = next;
    changed();
    // Before the change's answer nothing that is read is known to have the change: reading again waits for it.
    if (e.type === "outdated" || (e.type === "write" && e.phase === "answered")) for (const listener of [...outdated]) listener();
  };
  const send = whenCurrent(
    act,
    () => freshOf(currency) === "current",
    (phase) => tell({ type: "write", phase }),
    NOT_CURRENT,
  );
  const states = new Map<string, Sending>();
  const senders = new Map<string, ReturnType<typeof oneAtATime>>();
  const senderOf = (project: string) => {
    let sender = senders.get(project);
    if (!sender) {
      sender = oneAtATime(send, (now) => {
        states.set(project, now);
        changed();
      });
      senders.set(project, sender);
    }
    return sender;
  };
  const makings = new Map<string, Making>();
  const making = (project: string) => makings.get(project) ?? NOT_MAKING;
  const setMaking = (project: string, now: Making) => {
    makings.set(project, now);
    changed();
  };
  /** Which drawing of the room is open: an earlier one's reads are no longer shown anywhere. */
  let opened = 0;
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    currency: () => currency,
    fresh: () => freshOf(currency),
    onOutdated(listener) {
      outdated.add(listener);
      return () => void outdated.delete(listener);
    },
    outdated: () => tell({ type: "outdated" }),
    open() {
      const mine = ++opened;
      let open = true;
      tell({ type: "opened" });
      return {
        begin() {
          const from = currency.wrote;
          let told = false;
          return (answered) => {
            if (told || !open || opened !== mine) return;
            told = true;
            tell(answered ? { type: "read", from } : { type: "read-failed" });
          };
        },
        close() {
          open = false;
        },
      };
    },
    sending: (project) => states.get(project) ?? IDLE,
    press: (project, id, action) => senderOf(project).press(id, action),
    dismiss: (project, id) => senderOf(project).dismiss(id),
    making,
    async make(project, typed, create) {
      if (making(project).busy) return false;
      return makeStream(typed, create, (now) => setMaking(project, now));
    },
    madeKnown(project) {
      const now = making(project);
      if (now.why !== null) setMaking(project, { ...now, why: null });
    },
  };
}

/** This window's one room: the app's own changes. */
export const room: RoomWindow = roomWindow((action) => act(action));
