// What is waiting for you, defined once: the tab title, the top bar and the
// sidebar's count, the jump to the next one, and later the screen-edge strip
// all read this list, so they can't disagree. One entry per session, not per
// card: two questions from one session are one thing waiting.
//
// A session waits when it has a card here (an approval, a question, a plan),
// or when its agent says it waits without one (Claude Code's own registry:
// say, a prompt the hook doesn't cover). Sessions with cards come first,
// because they can be answered right here, then the rest; oldest first in
// each. A card's session may not be listed yet (it just started, or it's
// older than the sidebar's 300); it still counts.
//
// Limits: for a session waiting without a card, `since` is its last activity,
// not the moment it began waiting (the engine doesn't record that). And such a
// session older than the 300 that /api/sessions returns isn't seen at all:
// only cards are outside that cap.
import type { PendingRequest, Session } from "./api.ts";

export interface Waiting {
  /** agent:sessionId, as the sidebar and ?session= use it. */
  key: string;
  agent: string;
  /** A card to answer here, or only the agent's own word. */
  reason: "card" | "agent";
  /** Cards waiting for this session (0 when only the agent says so). */
  cards: number;
  /** When it started waiting: its oldest card, or the session's last activity. */
  since: number;
}

export function waitingList(sessions: Session[], requests: PendingRequest[]): Waiting[] {
  const byKey = new Map<string, Waiting>();
  for (const r of requests) {
    const key = `${r.agent}:${r.sessionId}`;
    const w = byKey.get(key);
    if (w) {
      w.cards += 1;
      w.since = Math.min(w.since, r.createdAt);
    } else byKey.set(key, { key, agent: r.agent, reason: "card", cards: 1, since: r.createdAt });
  }
  for (const s of sessions) {
    if (s.state !== "waiting" || byKey.has(s.key)) continue;
    byKey.set(s.key, { key: s.key, agent: s.agent, reason: "agent", cards: 0, since: s.updatedAt ?? 0 });
  }
  const rank = (w: Waiting) => (w.reason === "card" ? 0 : 1);
  return [...byKey.values()].sort((a, b) => rank(a) - rank(b) || a.since - b.since);
}

/** The browser tab's title: how many sessions wait, when any do. */
export const pageTitle = (waiting: Waiting[]) => (waiting.length ? `(${waiting.length}) Agent Connector` : "Agent Connector");
