// Team: a session its provider stopped (docs/team.md, "When a provider stops a session").
//
// A turn that ends at a usage limit or a provider's error says nothing of its session's work: the session was asked and
// couldn't answer. So it isn't a session that left its work undone, and it is no use to ask it again at once. It is
// asked again after a while that grows with each such turn in a row, until the provider lets a turn end by itself.
//
// Everything here is read from the turn records (src/turn-records.ts), which every agent's own adapter fills with how a
// turn ended: no provider is named, and a restart changes nothing. A reset time that is known for the agent's account is
// a hint for when to ask, and no more: the session may be signed in to another one. It never allows a turn, changes an
// account or a limit, or sends anything. The one that was known for a stop is the only thing kept beside the records:
// once it has come, the account is read anew and no longer says it.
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
  /** How many in a row were stopped, by either, up to PROVIDER_TRIES. */
  turns: number;
  /** Some of them for the other reason than the last. */
  mixed: boolean;
  /** When the first of them ended, and the last. */
  since: number;
  last: number;
  /** When its account may be used again, where that is known for this stop: also once that time has come. */
  reset: number | null;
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

/** When the agent's account, used up at that time, may be used again, as its provider says, or null: nothing is used up, or it isn't known. */
export type UsageResets = (agent: string, at: number) => number | null;

/**
 * That time from an account's windows: a reset after `at`, also one that has come since. With more than one used up,
 * the first: which of them stopped a session isn't known, and asking early costs one turn, not a night.
 */
export function usedUpUntil(windows: readonly UsageWindow[], at: number): number | null {
  const resets = windows.flatMap((w) => (w.usedPercent >= 100 && w.resetAt !== null && w.resetAt > at ? [w.resetAt] : []));
  return resets.length ? Math.min(...resets) : null;
}

const whyOf = (ended: string): ProviderStop["why"] | null => (ended === "usage-limit" ? "usage-limit" : ended === "error" ? "provider-error" : null);
const agentOf = (session: string) => session.slice(0, session.indexOf(":"));

const keeps = new WeakSet<Db>();
/** The reset kept for that stop, or null. A ledger opened at an earlier version has no place for one. */
function kept(db: Db, session: string, turn: number): number | null {
  if (!keeps.has(db)) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_provider_resets'").get()) return null;
    keeps.add(db);
  }
  const row = db.prepare("SELECT reset_at FROM team_provider_resets WHERE session = ? AND turn = ?").get(session, turn) as { reset_at: number } | undefined;
  return row ? Number(row.reset_at) : null;
}

/**
 * The reset that a stop is waited for, or null. One that was known while it was to come and has come since stays that,
 * whatever the account says by then. Until it comes the account has the word: what is no longer used up isn't waited for.
 * One from before the stop is no reset of it, whatever turn it was kept for.
 */
function resetOf(db: Db, session: string, stop: { turn: number; at: number }, now: number, resets?: UsageResets): number | null {
  const known = kept(db, session, stop.turn);
  if (known !== null && known > stop.at && known <= now) return known;
  const reset = resets?.(agentOf(session), stop.at) ?? null;
  return reset !== null && reset > stop.at ? reset : null;
}

/**
 * Keeps what is known now of the reset that a session's last stop is waited for, before it comes. Asked at each pass
 * over what waits for the session. It writes only what is new.
 */
export function keepReset(db: Db, session: string, now: number, resets?: UsageResets): void {
  const stop = resets ? providerStop(db, session, now, resets) : null;
  if (!stop || stop.reset === null || kept(db, session, stop.turn) === stop.reset || !keeps.has(db)) return;
  db.prepare(
    "INSERT INTO team_provider_resets(session, turn, reset_at) VALUES (?, ?, ?) ON CONFLICT(session) DO UPDATE SET turn = excluded.turn, reset_at = excluded.reset_at",
  ).run(session, stop.turn, stop.reset);
}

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
  const reset = why === "usage-limit" ? resetOf(db, session, { turn: Number(last.id), at }, now, resets) : null;
  return {
    why,
    turn: Number(last.id),
    turns: stopped.length,
    mixed: stopped.some((t) => t.ended !== last.ended),
    since: Number(stopped.at(-1)!.at),
    last: at,
    reset,
    wait: reset !== null ? Math.min(reset + RESET.after - at, RESET.most) : Math.min(WAITS[why] * 2 ** Math.min(stopped.length - 1, 10), WAITS.most),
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
