// Who an owner's message from the Team page is for, held to the engine's own reading (docs/team-conversation.md).
//
// A message from the Team page goes to one session. For a run's leader the page says so with `leading`
// (leadingRefusal, src/team-runs.ts). For any other session it says `recipient`: the project, and the stamp the
// engine itself gave for that session when the page listed who could be written to. The stamp stands for what the
// owner was shown of the session: that it is this session, in this project, with these roles. The message is
// delivered only while the engine reads the same again: when the request arrives, and at the reply channel's last
// reversible step. It only narrows: whoever may send the message may send it without the condition, and a condition
// that holds gives nothing more. A message is never sent to another session in its place.
import { createHash } from "node:crypto";
import type { Db } from "./db.ts";
import type { AgentSessionPrincipal } from "./messaging/principal.ts";

/** A session as its integration lists it now. */
export interface ListedNow {
  agent: string;
  sessionId: string;
  workspace: string | null;
  title: string | null;
}

/** One role a session holds in the project now, as the page names it. */
export interface RecipientRole {
  designation: string;
  role: string;
  label: string;
  /** The workstream it is for, or null for the whole project. */
  workstream: string | null;
  actions: string[];
}

/** One session the owner could write to from the Team page, with what the engine knows of it now. */
export interface TeamRecipient {
  /** "<agent>:<session id>". */
  session: string;
  agent: string;
  title: string | null;
  roles: RecipientRole[];
  /** What a message to it names, so that it is delivered only while all of the above is still so. */
  stamp: string;
}

export interface RecipientRefusal {
  status: 400 | 409;
  code: "invalid" | "recipient-gone" | "recipient-changed";
  error: string;
}

export interface RecipientDeps {
  /** The project a folder is placed in now, or null. Read at every check, never cached. */
  projectOf: (workspace: string | null) => string | null;
  /** Whether the session's access to Agent Connector stands now. */
  access: (principal: AgentSessionPrincipal, integration: string) => boolean;
  /** What the integrations list now. */
  listed: () => Promise<ListedNow[]>;
  /** A session by its own source, without waiting: its folder, false where it is closed or gone, undefined where that can't be told. */
  openNow: (session: string) => { workspace: string | null } | false | undefined;
}

const SESSION = /^([\w-]{1,40}):([\w-]{1,128})$/;
const GONE: RecipientRefusal = {
  status: 409,
  code: "recipient-gone",
  error: "That session isn't open in this project now. Nothing was sent. Choose a recipient again.",
};
const CHANGED: RecipientRefusal = {
  status: 409,
  code: "recipient-changed",
  error: "That session's role in this project changed since you chose it. Nothing was sent. Confirm the recipient again.",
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
   * What a message to this session names. Null where the session can't be written to as one of this project's now:
   * its folder is in another project or in none, or its access is revoked.
   */
  private facts(project: string, session: string, workspace: string | null): { roles: RecipientRole[]; stamp: string } | null {
    const named = SESSION.exec(session);
    if (!named || this.deps.projectOf(workspace) !== project) return null;
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: named[1], sessionId: named[2], workspace, evidence: [], trust: "routing" };
    if (!this.deps.access(principal, named[1])) return null;
    const roles = this.roles(project, session);
    const stamp = createHash("sha256")
      .update(JSON.stringify([session, project, roles.map((r) => r.designation).sort()]))
      .digest("hex");
    return { roles, stamp };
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
      if (!facts) continue;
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
    const now = (await this.deps.listed()).find((s) => `${s.agent}:${s.sessionId}` === session);
    if (!now) return { refusal: GONE };
    const check = (workspace: string | null): RecipientRefusal | null => {
      const facts = this.facts(project, session, workspace);
      return !facts ? GONE : facts.stamp !== stamp ? CHANGED : null;
    };
    const first = check(now.workspace);
    if (first) return { refusal: first };
    return {
      check: () => {
        const open = this.deps.openNow(session);
        return open === false ? GONE : check(open === undefined ? now.workspace : open.workspace);
      },
    };
  }
}
