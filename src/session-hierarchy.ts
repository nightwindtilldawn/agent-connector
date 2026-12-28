// Session hierarchy: which sessions a harness started to work for another
// session (subordinate agents, e.g. Codex's spawned threads). An agent module
// reports it from its own log (SessionUpdate.parent); the engine stores it as
// the owner's session key; everything else reads it from here, whatever the
// agent. A fork (a copy the user continues) and a reviewer thread are not
// subordinate. Claude Code's subagents aren't sessions at all: their usage is
// folded into the session that started them.
//
// What it decides elsewhere:
// - The sidebar nests a subordinate session under its owner (web/src/sessionTree.ts).
// - Messaging: a subordinate session is never a participant, as sender or
//   recipient, whatever its identity evidence (guardSessions, applied by the
//   Integrations registry). Nothing is redirected to the owner.
// - Usage: each session counts only its own calls; nothing rolls up.
import type { Db } from "./db.ts";
import { type Agent, type SessionRef, validIntegrationId } from "./agents/types.ts";
import type { Eligibility, Refusal, SessionInfo, SessionSource, Unavailable } from "./messaging/integration.ts";

/** The `parent` column's value for an owner that isn't known. */
export const UNKNOWN_OWNER = "";

const MAX_ID = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what's refused
const CONTROL = /[\u0000-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what's removed
const CONTROL_ALL = /[\u0000-\u001f\u007f]/g;

/**
 * The stored form of a reported owner: the owner's session key, or UNKNOWN_OWNER when the report says the
 * session is subordinate but its owner is malformed, missing or itself. Undefined: not subordinate. Fails closed:
 * a broken reference still marks the session subordinate.
 */
export function ownerKey(child: SessionRef, parent: SessionRef | "unknown" | "none" | undefined): string | undefined {
  if (parent === undefined || parent === "none") return undefined;
  if (parent === "unknown" || !parent || typeof parent !== "object") return UNKNOWN_OWNER;
  const { agent, sessionId } = parent;
  if (!validIntegrationId(agent) || typeof sessionId !== "string" || !sessionId || sessionId.length > MAX_ID || CONTROL.test(sessionId)) return UNKNOWN_OWNER;
  if (agent === child.agent && sessionId === child.sessionId) return UNKNOWN_OWNER;
  return `${agent}:${sessionId}`;
}

/** A role field as stored: one line, at most 80 characters; undefined when empty or not text. */
export function roleText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/\s+/g, " ").replace(CONTROL_ALL, "").trim();
  if (!line) return undefined;
  return line.length > 80 ? line.slice(0, 79) + "…" : line;
}

/**
 * What's known of a session's place: its owner (a subordinate session; UNKNOWN_OWNER when the owner isn't known),
 * undefined (not subordinate), or Unavailable (not classified yet, or the lookup failed: never read as either).
 */
export type OwnerLookup = (agent: string, sessionId: string) => string | undefined | Unavailable;

const unclassified = (reason: string): Unavailable => ({ ok: false, unavailable: true, reason });

/**
 * Owners as the ledger records them. For an agent whose logs say whether each session is subordinate
 * (Agent.reportsOwnership), a session whose log hasn't said so yet (not read, unreadable, or not in the ledger) is
 * Unavailable, never taken for a conversation. Other agents have no subordinate sessions the ledger knows of.
 */
export function ledgerOwners(db: Db, agents: readonly Pick<Agent, "id" | "reportsOwnership">[] = []): OwnerLookup {
  const reporting = new Set(agents.filter((a) => a.reportsOwnership).map((a) => a.id));
  const get = db.prepare("SELECT parent, classified FROM sessions WHERE key = ?");
  return (agent, sessionId) => {
    const row = get.get(`${agent}:${sessionId}`) as { parent?: string | null; classified?: number } | undefined;
    if (typeof row?.parent === "string") return row.parent;
    if (reporting.has(agent) && !row?.classified) return unclassified("Whether that session is a subordinate agent isn't known yet.");
    return undefined;
  };
}

/**
 * Whether a session may take part in agent messaging, as far as the hierarchy goes: yes (not subordinate), a
 * refusal (subordinate, whoever its owner), or Unavailable (not known now; a lookup that throws is Unavailable too).
 */
export function participation(ownerOf: OwnerLookup, agent: string, sessionId: string): { ok: true } | Refusal | Unavailable {
  let owner: ReturnType<OwnerLookup>;
  try {
    owner = ownerOf(agent, sessionId);
  } catch {
    return unclassified("Whether that session is a subordinate agent couldn't be checked now.");
  }
  if (owner === undefined) return { ok: true };
  if (typeof owner === "object") return owner;
  return { ok: false, reason: SUBORDINATE_REFUSAL };
}

export const SUBORDINATE_REFUSAL = "That session is a subordinate agent working for another session; it doesn't take part in agent messaging.";

/**
 * A session source that admits no subordinate session: eligibility refuses it (so a bind, every call and every
 * send to or from it are refused, and a live grant is revoked), and the list leaves it out. The source's own rules
 * still apply to everything else. The refusal doesn't name the owner.
 */
export function guardSessions(agent: string, source: SessionSource, ownerOf: OwnerLookup): SessionSource {
  const place = (id: string) => participation(ownerOf, agent, id);
  const guarded: SessionSource = {
    eligibility(sessionId, anchor): Eligibility | Promise<Eligibility> {
      const before = place(sessionId);
      // A confirmed subordinate is refused without asking the source. One not classified is still asked: the
      // source's refusal (no such session, not visible) is the answer then, never a "try again" for ever.
      if (!before.ok && !("unavailable" in before && before.unavailable)) return before;
      const verdict = source.eligibility(sessionId, anchor);
      // Asked again once the source answers: a session classified meanwhile is held to it; one still not
      // classified is Unavailable.
      const after = (v: Eligibility): Eligibility => {
        if (!v.ok) return v;
        const now = place(sessionId);
        return now.ok ? v : now;
      };
      return verdict instanceof Promise ? verdict.then(after) : after(verdict);
    },
  };
  const folderNow = source.folderNow?.bind(source);
  if (folderNow) guarded.folderNow = folderNow;
  const openNow = source.openNow?.bind(source);
  // As `eligibility` above: a subordinate is none of this source's sessions, and one not classified can't be told.
  if (openNow)
    guarded.openNow = (sessionId) => {
      const here = place(sessionId);
      if (!here.ok) return "unavailable" in here && here.unavailable ? undefined : false;
      return openNow(sessionId);
    };
  // Only refreshes what `openNow` reads, and `openNow` above still says nothing of a session that isn't this source's.
  const lookAgain = source.lookAgain?.bind(source);
  if (lookAgain) guarded.lookAgain = lookAgain;
  const list = source.list?.bind(source);
  if (list) {
    guarded.list = async (): Promise<SessionInfo[]> => (await list()).filter((s) => place(s.sessionId).ok);
  }
  return guarded;
}
