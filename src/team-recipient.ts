// Who an owner's message from the Team page is for, held to the engine's own reading (docs/team-conversation.md).
//
// A message from the Team page goes to one session. For a run's leader the page says so with `leading`
// (leadingRefusal, src/team-runs.ts). For any other session it says `recipient`: the project, and the stamp the
// engine itself gave for that session when the page listed who could be written to. The stamp stands for what the
// owner was shown of the session, as a generation and not only a name: this session on this channel, in this project
// as its folder is verified now, placed where it is placed, with these roles, taking part in this run or in none.
// The message is delivered only while the engine reads the same again: when the request arrives, and at the reply
// channel's last reversible step. Not knowing is not the same: where the session can't be read then and what was
// read on arrival is old, or the project's folder can't be verified, nothing is sent. It only narrows: whoever may
// send the message may send it without the condition, and a condition that holds gives nothing more. A message is
// never sent to another session in its place.
//
// A message for a leader is held the same way beside its own condition (`holdNow`): the ledger says who leads, and
// only this reading says whether that session is still open in the project, on the channel the message was taken for.
//
// What the engine can't see is the adapter's: a client that puts another conversation behind the same session id
// with nothing to observe, after the last check (docs/adr/0012-project-coordinator-and-team-conversation.md).
import { createHash } from "node:crypto";
import type { RecipientRole, TeamRecipient } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { AgentSessionPrincipal } from "./messaging/principal.ts";

/** A session as its integration lists it now. */
export interface ListedNow {
  agent: string;
  sessionId: string;
  workspace: string | null;
  title: string | null;
}

export type { RecipientRole, TeamRecipient } from "./api-types.ts";

export interface RecipientRefusal {
  status: 400 | 409;
  code: "invalid" | "recipient-gone" | "recipient-changed" | "recipient-unknown";
  error: string;
}

/** How long what was read of a session on arrival stands in for a source that can't say at once whether it is open. */
export const LISTING_STANDS_MS = 60_000;

export interface RecipientDeps {
  /** The project a folder is placed in now, or null. Read at every check, never cached. */
  projectOf: (workspace: string | null) => string | null;
  /** Whether the session's access to Agent Connector stands now. */
  access: (principal: AgentSessionPrincipal, integration: string) => boolean;
  /** What the integrations list now. */
  listed: () => Promise<ListedNow[]>;
  /** A session by its own source, without waiting: its folder, false where it is closed or gone, undefined where that can't be told. */
  openNow: (session: string) => { workspace: string | null } | false | undefined;
  /** Which registration of its agent's channel serves a session now (Integrations.registration), or null where none does. */
  registration: (agent: string) => string | null;
  /** A project's folder identity as it is verified now, or null where it can't be. Read at every check. */
  identity: (project: string) => string | null;
  /** Where the organization's record places a session, with what put it there (Workstreams.placementMark). Only compared. */
  placement: (session: string) => unknown[] | null;
  clock?: () => number;
}

const SESSION = /^([\w-]{1,40}):([\w-]{1,128})$/;
/** What a stamp is made of. A stamp of another make never matches, so the page reads the recipients again. */
const STAMP_SCHEMA = 2;
const GONE: RecipientRefusal = {
  status: 409,
  code: "recipient-gone",
  error: "That session isn't open in this project now. Nothing was sent. Choose a recipient again.",
};
const CHANGED: RecipientRefusal = {
  status: 409,
  code: "recipient-changed",
  error: "That session's part in this project changed since you chose it. Nothing was sent. Confirm the recipient again.",
};
const UNKNOWN: RecipientRefusal = {
  status: 409,
  code: "recipient-unknown",
  error: "Agent Connector can't tell whether that session is still open. Nothing was sent. Confirm the recipient again.",
};
const UNVERIFIED: RecipientRefusal = {
  status: 409,
  code: "recipient-unknown",
  error: "Agent Connector can't verify this project's folder now. Nothing was sent. Confirm the recipient again.",
};
const INVALID: RecipientRefusal = {
  status: 400,
  code: "invalid",
  error: "`recipient` must be exactly a project and a stamp: { project: string, stamp: string }.",
};

export class TeamRecipients {
  private readonly db: Db;
  private readonly deps: RecipientDeps;

  constructor(db: Db, deps: RecipientDeps) {
    this.db = db;
    this.deps = deps;
  }

  /** The roles a session holds in a project now, oldest first. */
  private roles(project: string, session: string): RecipientRole[] {
    const rows = this.db
      .prepare("SELECT id, role, label, scope, actions FROM work_designations WHERE project = ? AND session = ? AND state = 'live' ORDER BY created_at, id")
      .all(project, session) as Array<{ id: string; role: string; label: string; scope: string; actions: string }>;
    return rows.map((d) => {
      let actions: string[] = [];
      try {
        const read = JSON.parse(d.actions);
        if (Array.isArray(read)) actions = read.filter((a) => typeof a === "string");
      } catch {}
      return { designation: d.id, role: d.role, label: d.label, workstream: d.scope || null, actions };
    });
  }

  /**
   * What a message to this session names, or why there is nothing to name. The session can't be written to as one of
   * this project's now: its folder is in another project or in none, its access is revoked, or no channel serves it.
   * Or the project's folder can't be verified: an identity nobody knows is not the same identity on two readings, so
   * no stamp is made over one and none is matched.
   */
  private facts(project: string, session: string, workspace: string | null): { roles: RecipientRole[]; stamp: string } | RecipientRefusal {
    const named = SESSION.exec(session);
    if (!named || this.deps.projectOf(workspace) !== project) return GONE;
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: named[1], sessionId: named[2], workspace, evidence: [], trust: "routing" };
    if (!this.deps.access(principal, named[1])) return GONE;
    return this.stamped(project, session);
  }

  /**
   * The stamp of a session in a project, from what can be read at once, without asking where the session is open: its
   * channel's registration, the project's verified folder, its place, its roles and the run it takes part in.
   */
  private stamped(project: string, session: string): { roles: RecipientRole[]; stamp: string } | RecipientRefusal {
    const named = SESSION.exec(session);
    if (!named) return GONE;
    const channel = this.deps.registration(named[1]);
    if (channel === null) return GONE;
    const identity = this.deps.identity(project);
    if (identity === null) return UNVERIFIED;
    const roles = this.roles(project, session);
    const stamp = createHash("sha256")
      .update(
        JSON.stringify([
          STAMP_SCHEMA,
          session,
          channel,
          project,
          identity,
          this.deps.placement(session),
          roles.map((r) => r.designation).sort(),
          this.participation(session),
        ]),
      )
      .digest("hex");
    return { roles, stamp };
  }

  /** The run a session takes part in and its participation epoch. Taking part in none is a value of its own. */
  private participation(session: string): unknown[] | null {
    const part = this.db.prepare("SELECT run, epoch FROM team_membership WHERE session = ?").get(session) as { run: string | null; epoch: number } | undefined;
    return part ? [part.run, Number(part.epoch)] : null;
  }

  /** Every session the owner could write to in a project now, in the order the integrations list them. `visible`: those this owner is told of. */
  async list(project: unknown, visible: (session: string) => boolean = () => true): Promise<TeamRecipient[]> {
    if (typeof project !== "string" || !project.trim() || project.length > 1024) return [];
    const out: TeamRecipient[] = [];
    const seen = new Set<string>();
    for (const s of await this.deps.listed()) {
      const session = `${s.agent}:${s.sessionId}`;
      if (seen.has(session) || !visible(session)) continue;
      const facts = this.facts(project, session, s.workspace);
      if ("code" in facts) continue;
      seen.add(session);
      out.push({ session, agent: s.agent, title: s.title, ...facts });
    }
    return out;
  }

  /**
   * Holds one message to what it says of its recipient. The answer is a refusal, or the check to ask again without
   * waiting at the last reversible step of the delivery: by then the session is read from its own source where that
   * can be told at once, and from the listing this call made otherwise.
   */
  async hold(recipient: unknown, session: string): Promise<{ refusal: RecipientRefusal } | { check: () => RecipientRefusal | null }> {
    const named = recipient !== null && typeof recipient === "object" && !Array.isArray(recipient) ? (recipient as Record<string, unknown>) : null;
    const { project, stamp } = named ?? {};
    if (
      !named ||
      Object.keys(named).length !== 2 ||
      typeof project !== "string" ||
      !project.trim() ||
      project.length > 1024 ||
      typeof stamp !== "string" ||
      !/^[0-9a-f]{64}$/.test(stamp)
    )
      return { refusal: INVALID };
    return this.held(project, session, stamp);
  }

  /**
   * The same hold for a message that names its recipient as a leader (`leading`, src/team-runs.ts). The ledger says
   * who leads, and not whether that session is still open in the project, in a folder that is verified, on the channel
   * the message was accepted for. Such a message carries no stamp, so it is held to the session as the engine reads it
   * when the message arrives: refused there where the session couldn't be written to as itself, and at the last step
   * where it is no longer what it was then. "When it arrives" is this call, before anything is waited for: the caller
   * chose the channel and asked the ledger who leads in the same step, and what changes while the sessions are listed
   * is a change, not what the message is held to.
   */
  holdNow(project: string, session: string): Promise<{ refusal: RecipientRefusal } | { check: () => RecipientRefusal | null }> {
    return this.held(project, session);
  }

  /** `stamp`: what the message named, or undefined to take what is read of the session now. */
  private async held(project: string, session: string, stamp?: string): Promise<{ refusal: RecipientRefusal } | { check: () => RecipientRefusal | null }> {
    const clock = this.deps.clock ?? Date.now;
    // What a listing says of a session is as old as the asking for it: an answer that was long in coming, from this
    // session's source or behind another's, is that old when it is used.
    const askedAt = clock();
    // A message that names no stamp is held to what is read of its session here, before the listing is waited for.
    // A listing can be long in coming, behind any integration's: a channel registered anew or a folder verified as
    // another in that time must not become what the message is held to.
    let pinned = stamp;
    if (pinned === undefined) {
      const before = this.stamped(project, session);
      if ("code" in before) return { refusal: before };
      pinned = before.stamp;
    }
    const now = (await this.deps.listed()).find((s) => `${s.agent}:${s.sessionId}` === session);
    if (!now) return { refusal: GONE };
    /** The session's stamp as it is read in this folder, or why the message isn't for it: `as` is the stamp it has to be. */
    const read = (workspace: string | null, as: string): RecipientRefusal | string => {
      const facts = this.facts(project, session, workspace);
      return "code" in facts ? facts : facts.stamp !== as ? CHANGED : facts.stamp;
    };
    const first = read(now.workspace, pinned);
    if (typeof first !== "string") return { refusal: first };
    const check = (): RecipientRefusal | null => {
      const open = this.deps.openNow(session);
      if (open === false) return GONE;
      // A message can wait in a queue for its turn. What was listed when it arrived stands in only while it is new.
      if (open === undefined && clock() - askedAt > LISTING_STANDS_MS) return UNKNOWN;
      const again = read(open === undefined ? now.workspace : open.workspace, first);
      return typeof again === "string" ? null : again;
    };
    // Asked once as the message is accepted too, so that it isn't accepted on a listing that was never new.
    const late = check();
    return late ? { refusal: late } : { check };
  }
}
