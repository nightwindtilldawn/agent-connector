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
import { type SessionRef, validIntegrationId } from "./agents/types.ts";
import type { Eligibility, SessionInfo, SessionSource } from "./messaging/integration.ts";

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
export function ownerKey(child: SessionRef, parent: SessionRef | "unknown" | undefined): string | undefined {
  if (parent === undefined) return undefined;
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

/** The owner a session key names: undefined when not subordinate, UNKNOWN_OWNER when the owner isn't known. */
export type OwnerLookup = (agent: string, sessionId: string) => string | undefined;

/** Owners as the ledger records them. */
export function ledgerOwners(db: Db): OwnerLookup {
  const get = db.prepare("SELECT parent FROM sessions WHERE key = ?");
  return (agent, sessionId) => {
    const row = get.get(`${agent}:${sessionId}`) as { parent?: string | null } | undefined;
    return typeof row?.parent === "string" ? row.parent : undefined;
  };
}

export const SUBORDINATE_REFUSAL = "That session is a subordinate agent working for another session; it doesn't take part in agent messaging.";

/**
 * A session source that admits no subordinate session: eligibility refuses it (so a bind, every call and every
 * send to or from it are refused, and a live grant is revoked), and the list leaves it out. The source's own rules
 * still apply to everything else. The refusal doesn't name the owner.
 */
export function guardSessions(agent: string, source: SessionSource, ownerOf: OwnerLookup): SessionSource {
  const subordinate = (id: string) => ownerOf(agent, id) !== undefined;
  const guarded: SessionSource = {
    eligibility(sessionId): Eligibility | Promise<Eligibility> {
      const refused: Eligibility = { ok: false, reason: SUBORDINATE_REFUSAL };
      if (subordinate(sessionId)) return refused;
      const verdict = source.eligibility(sessionId);
      // Asked again once the source answers: a session that became subordinate meanwhile is still refused.
      if (verdict instanceof Promise) return verdict.then((v) => (v.ok && subordinate(sessionId) ? refused : v));
      return verdict;
    },
  };
  const list = source.list?.bind(source);
  if (list) {
    guarded.list = async (): Promise<SessionInfo[]> => (await list()).filter((s) => !subordinate(s.sessionId));
  }
  return guarded;
}
