// Team: a session its provider stopped (docs/team.md, "When a provider stops a session").
//
// A turn that ends at a usage limit or a provider's error says nothing of its session's work: the session was asked and
// couldn't answer. So it isn't a session that left its work undone, and it is no use to ask it again at once. It is
// asked again after a while that grows with each such turn in a row, until the provider lets a turn end by itself.
//
// Everything here is read from the turn records (src/turn-records.ts), which every agent's own adapter fills with how a
// turn ended: no provider is named, and nothing is kept beside them, so a restart changes nothing. A reset time that is
// known for the agent's account is a hint for when to ask, and no more: the session may be signed in to another one. It
// never allows a turn, changes an account or a limit, or sends anything.
import type { Db } from "./db.ts";

const MINUTE = 60_000;
/** How long after the first such turn a session is asked again. Each further one in a row doubles it, up to `most`. */
const WAITS = { "usage-limit": 5 * MINUTE, "provider-error": MINUTE, most: 60 * MINUTE } as const;
/** After a reset that is known it is asked this much later, and never later than `most`, since the hint may be for another account. */
const RESET = { after: MINUTE, most: 6 * 60 * MINUTE } as const;
/**
 * After so many such turns in a row the session is asked no more by itself, and what it was asked for is listed as
 * stalled. Each is a turn of its run. An hour apart at the most, they last a night.
 */
export const PROVIDER_TRIES = 12;

export interface ProviderStop {
  why: "usage-limit" | "provider-error";
  /** The record of the last turn that ended so. */
  turn: number;
  /** How many in a row did, up to PROVIDER_TRIES. */
  turns: number;
  /** When the first of them ended, and the last. */
  since: number;
  last: number;
  /** How long after `last` the session isn't asked. */
  wait: number;
}

/** One usage window of an agent's account, as its provider last said (src/quotas.ts). */
export interface UsageWindow {
  label: string;
  usedPercent: number;
  /** Null where it isn't known. */
  resetAt: number | null;
}

/** When the agent's account may be used again, as its provider says, or null: nothing is used up, or it isn't known. */
export type UsageResets = (agent: string) => number | null;

/**
 * That time from an account's windows. With more than one used up, the first: which of them stopped a session isn't
 * known, and asking early costs one turn, not a night.
 */
export function usedUpUntil(windows: readonly UsageWindow[], now: number): number | null {
  const resets = windows.flatMap((w) => (w.usedPercent >= 100 && w.resetAt !== null && w.resetAt > now ? [w.resetAt] : []));
  return resets.length ? Math.min(...resets) : null;
}

const whyOf = (ended: string): ProviderStop["why"] | null => (ended === "usage-limit" ? "usage-limit" : ended === "error" ? "provider-error" : null);
const agentOf = (session: string) => session.slice(0, session.indexOf(":"));

/** What the session's last turns say of its provider: null unless the last one that ended was stopped by it. */
export function providerStop(db: Db, session: string, now: number, resets?: UsageResets): ProviderStop | null {
  const turns = db
    .prepare("SELECT id, ended, ended_at AS at FROM turn_records WHERE session = ? AND ended IS NOT NULL AND late = 0 ORDER BY id DESC LIMIT ?")
    .all(session, PROVIDER_TRIES) as Array<{ id: number; ended: string; at: number }>;
  const other = turns.findIndex((t) => whyOf(t.ended) === null);
  const stopped = other < 0 ? turns : turns.slice(0, other);
  const last = stopped[0];
  if (!last) return null;
  const why = whyOf(last.ended)!;
  const at = Number(last.at);
  const reset = why === "usage-limit" ? (resets?.(agentOf(session)) ?? null) : null;
  return {
    why,
    turn: Number(last.id),
    turns: stopped.length,
    since: Number(stopped.at(-1)!.at),
    last: at,
    wait:
      reset !== null && reset > now ? Math.min(reset + RESET.after - at, RESET.most) : Math.min(WAITS[why] * 2 ** Math.min(stopped.length - 1, 10), WAITS.most),
  };
}

/**
 * Whether the last that is known of an agent's sessions is that a usage limit stopped one of them: another session of
 * that agent is no help then. Once a turn of any of them ends by itself it isn't so any more, nor after as long as a
 * limit is waited for.
 */
export function usageSpent(db: Db, agent: string, now: number): boolean {
  const last = db
    .prepare(
      `SELECT ended, ended_at AS at FROM turn_records WHERE substr(session, 1, length(?1) + 1) = ?1 || ':' AND late = 0
          AND ended IN ('finished', 'usage-limit') AND ended_at > ?2 ORDER BY ended_at DESC, id DESC LIMIT 1`,
    )
    .get(agent, now - RESET.most) as { ended: string } | undefined;
  return last?.ended === "usage-limit";
}
