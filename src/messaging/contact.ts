// Contact (docs/working-state-teams-specs.md, M4 "Contact"): whether one session may signal another now, by
// messaging's own rules, decided from records alone. A leader's offer of a task is such a signal, and it passes the
// checks a message between the two sessions would pass. They are the same guard objects messaging runs
// (src/messaging/guards.ts), in messaging's order, against the same records: not a copy of their rules.
//
// Nothing here sends a message, starts a turn, calls a model or reads billing state, and nothing here writes: a
// pair's approval is read, never given. The guards that concern a message's text, its delivery, its reply or its
// exchange are not run, because a signal with no message has none of those.
import { type Guard, type GuardDeps, runGuards, STAGE7_GUARDS } from "./guards.ts";
import type { Eligibility, Integrations, Unavailable } from "./integration.ts";
import type { MessagingPolicy } from "./policy.ts";
import type { AgentSessionPrincipal, TrustLevel } from "./principal.ts";

/** The guards that decide whether a session may reach another at all, by id. They run in the order messaging lists them. */
const CONTACT_GUARDS: ReadonlySet<string> = new Set([
  "identified-sender",
  "enabled",
  "not-self",
  "recipient-visible",
  "project-authorization",
  "pair-approval",
]);
/** The one guard that can hold: the owner is asked before two sessions' first contact. */
const PAIR_APPROVAL = "pair-approval";

export interface ContactDeps {
  /** The session hierarchy as messaging reads it: a subordinate session takes no part. */
  integrations: Pick<Integrations, "participation">;
  /** The records messaging's guards read. */
  records: GuardDeps;
  /** The owner's messaging policy, read at each check. */
  policy: () => MessagingPolicy;
  /** The guards messaging runs. Stage 7's unless the engine was built with others. */
  guards?: readonly Guard[];
}

/** A session as its integration lists it now, or its refusal. A check that couldn't be made is never passed in. */
export type Listed = Exclude<Eligibility, Unavailable>;

export interface ContactQuestion {
  from: AgentSessionPrincipal;
  to: { agent: string; sessionId: string };
  /** The trust the signal needs of its sender. */
  requiredTrust: TrustLevel;
  /** The recipient as its integration lists it now, read just before the transaction, or null when it has no listing. */
  recipient: Listed | null;
  /** The sender as its integration lists it now, when the sender isn't making a call of its own that was just admitted. */
  sender?: Listed;
  /** False to leave the pair's approval out: the owner is deciding this one contact now. */
  pairApproval?: boolean;
}

/** Allow; hold, when the owner is asked first; or deny, for any reason. A caller tells a sender no more than that. */
export type ContactVerdict = "allow" | "hold" | "deny";

export class Contact {
  private readonly deps: ContactDeps;

  constructor(deps: ContactDeps) {
    this.deps = deps;
  }

  /** What messaging's contact guards say now. Synchronous and read-only, so it can be the last word inside a write transaction. */
  check(q: ContactQuestion): ContactVerdict {
    const guards = (this.deps.guards ?? STAGE7_GUARDS).filter((g) => CONTACT_GUARDS.has(g.id) && (q.pairApproval !== false || g.id !== PAIR_APPROVAL));
    const verdict = runGuards(
      guards,
      {
        from: q.from,
        to: q.to,
        text: undefined,
        replyTo: null,
        requireReply: false,
        requiredTrust: q.requiredTrust,
        policy: this.deps.policy(),
        now: Date.now(),
        delivery: undefined,
        recipient: q.recipient,
        sender: q.sender,
        senderDelivery: undefined,
      },
      this.deps.records,
    );
    return verdict.kind;
  }

  /**
   * Both sessions' place in the session hierarchy, read now, as messaging reads it in the transaction that writes
   * its decision (placeNow, src/messaging/messenger.ts): `subordinate` when either works for another session, and
   * `unknown` when either can't be classified now, which is not a verdict on it.
   */
  hierarchy(...sessions: Array<{ agent: string; sessionId: string }>): "ok" | "subordinate" | "unknown" {
    let unknown = false;
    for (const s of sessions) {
      const placed = this.deps.integrations.participation(s.agent, s.sessionId);
      if (placed.ok) continue;
      if (!("unavailable" in placed) || !placed.unavailable) return "subordinate";
      unknown = true;
    }
    return unknown ? "unknown" : "ok";
  }
}
