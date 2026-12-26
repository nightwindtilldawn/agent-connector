// What is waiting for you, defined once: the tab title, the top bar's count
// and its jump, and the app's screen-edge strip all read this list, so they
// can't disagree. One entry per session, not per request: three approvals
// from one session are one thing waiting, with three requests.
//
// A session waits when it has a card here (an approval, a question, a plan),
// or when its agent says it waits without one (Claude Code's own registry:
// say, a prompt the hook doesn't cover). Order, the same for every agent:
//   1. priority: an approval, then a question, then a plan, then a request of
//      a kind not named here, then the agent's own word (a session takes its
//      most urgent request's priority);
//   2. oldest first (its oldest request, or its last activity);
//   3. the session key, so equal ones never swap.
// A card's session may not be listed yet (it just started, or it's older than
// the sidebar's 300); it still counts.
//
// Limits: for a session waiting without a card, `since` is its last activity,
// not the moment it began waiting (the engine doesn't record that). And such a
// session older than the 300 that /api/sessions returns isn't seen at all:
// only cards are outside that cap.
//
// Everything here is plain functions of the data, tested with plain Node.
import { projectName, type PendingRequest, type Session } from "./api.ts";

/** 0 approval, 1 question, 2 plan, 3 a request of another kind, 4 only the agent's own word. */
export type Priority = 0 | 1 | 2 | 3 | 4;

export interface RequestCounts {
  approval: number;
  question: number;
  plan: number;
  /** Requests of a kind this page doesn't name. */
  other: number;
}

export interface Waiting {
  /** agent:sessionId, as the sidebar and ?session= use it. */
  key: string;
  agent: string;
  /** A card to answer here, or only the agent's own word. */
  reason: "card" | "agent";
  priority: Priority;
  /** Cards waiting for this session (0 when only the agent says so). */
  cards: number;
  counts: RequestCounts;
  /** The ids of its waiting requests, each once. */
  requestIds: string[];
  /** When it started waiting: its oldest request, or the session's last activity (0 if unknown). */
  since: number;
}

const KIND: Record<string, { priority: Priority; count: keyof RequestCounts }> = {
  permission: { priority: 0, count: "approval" },
  question: { priority: 1, count: "question" },
  plan: { priority: 2, count: "plan" },
};
const kindOf = (r: PendingRequest) => KIND[r.kind] ?? { priority: 3 as Priority, count: "other" as const };
const noCounts = (): RequestCounts => ({ approval: 0, question: 0, plan: 0, other: 0 });

/** The requests that wait for an answer, each once: not one whose answer was given, unless it surely failed and can be given again. */
export function unanswered<T extends Pick<PendingRequest, "id" | "delivery">>(requests: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const r of requests) if (!(r.delivery && !r.delivery.retryable) && !byId.has(r.id)) byId.set(r.id, r);
  return [...byId.values()];
}

export function waitingList(sessions: Session[], requests: PendingRequest[]): Waiting[] {
  const byKey = new Map<string, Waiting>();
  for (const r of unanswered(requests)) {
    const key = `${r.agent}:${r.sessionId}`;
    const { priority, count } = kindOf(r);
    const w = byKey.get(key) ?? { key, agent: r.agent, reason: "card", priority, cards: 0, counts: noCounts(), requestIds: [], since: r.createdAt };
    w.cards += 1;
    w.counts[count] += 1;
    w.requestIds.push(r.id);
    w.priority = Math.min(w.priority, priority) as Priority;
    w.since = Math.min(w.since, r.createdAt);
    byKey.set(key, w);
  }
  for (const s of sessions) {
    if (s.state !== "waiting" || byKey.has(s.key)) continue;
    byKey.set(s.key, { key: s.key, agent: s.agent, reason: "agent", priority: 4, cards: 0, counts: noCounts(), requestIds: [], since: s.updatedAt ?? 0 });
  }
  return [...byKey.values()].sort((a, b) => a.priority - b.priority || a.since - b.since || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The browser tab's title: how many sessions wait, when any do. */
export const pageTitle = (waiting: Waiting[]) => (waiting.length ? `(${waiting.length}) Agent Connector` : "Agent Connector");

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The requests in words, most urgent first: "3 approvals", "1 approval · 2 questions". Null when there are none. */
export function countWords(c: RequestCounts): string | null {
  const parts = [
    c.approval && plural(c.approval, "approval"),
    c.question && plural(c.question, "question"),
    c.plan && plural(c.plan, "plan"),
    c.other && plural(c.other, "other request"),
  ].filter(Boolean) as string[];
  return parts.length ? parts.join(" · ") : null;
}

/** One row of the strip: which session, and what it waits on. */
export interface WaitingRow extends Waiting {
  title: string;
  what: string;
}

/**
 * The strip's rows, in waitingList's order. The title is the session's own,
 * else its folder's name. One request names itself ("Approval: Bash",
 * "Question", "Plan confirmation"); several are counted. Only the tool's name
 * is shown, never its input: the strip sits above other apps, even while
 * screen sharing.
 */
export function waitingRows(sessions: Session[], requests: PendingRequest[]): WaitingRow[] {
  const byKey = new Map(sessions.map((s) => [s.key, s]));
  const byId = new Map(requests.map((r) => [r.id, r]));
  return waitingList(sessions, requests).map((w) => {
    const cards = w.requestIds.map((id) => byId.get(id)!);
    const session = byKey.get(w.key);
    const folder = cards.find((c) => c.cwd)?.cwd ?? session?.cwd ?? null;
    const title = session?.title?.trim() || (folder ? projectName(folder) : "New session");
    let what = "Waiting for you";
    if (cards.length === 1) {
      const only = cards[0];
      what =
        only.kind === "permission"
          ? `Approval: ${only.toolName}`
          : only.kind === "question"
            ? "Question"
            : only.kind === "plan"
              ? "Plan confirmation"
              : "Request";
    } else if (cards.length > 1) what = countWords(w.counts) ?? plural(cards.length, "request");
    return { ...w, title, what };
  });
}

/** The strip's header line under the count: every waiting request across sessions, by kind. Null when none. */
export function waitingSummary(rows: Waiting[]): string | null {
  const total = noCounts();
  for (const w of rows) for (const k of Object.keys(total) as Array<keyof RequestCounts>) total[k] += w.counts[k];
  return countWords(total);
}

// ---- How the strip presents the list ----

/** Display mode, chosen in Settings: adaptive (one row alone, more as a list), a compact counter, or always the list. */
export type StripMode = "adaptive" | "compact" | "expanded";
/** A collapse or expand the user chose on the strip itself; it holds until they change it or the mode. */
export type StripManual = "collapsed" | "expanded" | null;
export type StripView =
  | { kind: "hidden" }
  | { kind: "compact" }
  | { kind: "single" }
  | { kind: "list"; rows: number; overflow: number }
  /** Nothing waits, but sessions shown as working do. */
  | { kind: "working" };

/** Rows shown at most; the rest are counted, and the footer opens the next one. */
export const MAX_STRIP_ROWS = 5;

/**
 * Which presentation: nothing waiting or working hides it; a manual choice
 * wins over the mode; only working sessions are their own section; adaptive
 * shows one waiting session as a lone row; a list shows up to `fitRows` (at
 * most five) and counts the rest. `working` is how many working sessions the
 * strip shows (0 when that's turned off).
 */
export function stripView(count: number, mode: StripMode, manual: StripManual, fitRows = MAX_STRIP_ROWS, working = 0): StripView {
  if (count <= 0 && working <= 0) return { kind: "hidden" };
  const collapsed = manual ? manual === "collapsed" : mode === "compact";
  if (collapsed) return { kind: "compact" };
  if (count <= 0) return { kind: "working" };
  if (mode === "adaptive" && count === 1) return { kind: "single" };
  const rows = Math.max(1, Math.min(count, MAX_STRIP_ROWS, fitRows));
  return { kind: "list", rows, overflow: count - rows };
}

/** How many rows fit in `height` px with a header and a footer, less `taken` for other sections: at least one, at most five. */
export function fitRows(height: number, sizes = { row: 52, header: 52, footer: 34, padding: 8 }, taken = 0): number {
  const room = height - taken - sizes.header - sizes.footer - sizes.padding;
  return Math.max(1, Math.min(MAX_STRIP_ROWS, Math.floor(room / sizes.row)));
}

/**
 * While the pointer is on the strip, rows keep the order they had, so the one
 * under it doesn't change: known rows in their old order, new ones after,
 * resolved ones gone. Otherwise the list's own order.
 */
export function keepOrder<T extends { key: string }>(previous: string[], rows: T[], frozen: boolean): T[] {
  if (!frozen) return rows;
  const at = new Map(previous.map((k, i) => [k, i]));
  const known = rows.filter((r) => at.has(r.key)).sort((a, b) => at.get(a.key)! - at.get(b.key)!);
  return [...known, ...rows.filter((r) => !at.has(r.key))];
}

/** A waiting time in a few characters: "now", "4m", "2h", "3d"; "" when unknown. */
export function shortAge(since: number, now = Date.now()): string {
  if (!since) return "";
  const s = Math.max(0, Math.floor((now - since) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
