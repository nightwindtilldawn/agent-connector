// The Team room's own rules, with nothing of the browser in them: who is in the team and where (the left column),
// the one feed (grouping, deduplication, filters, what is unread), what the owner wrote from this page and how each
// message stands, who the composer writes to, and who can be made leader from the header.
//
// The left column reads a `Roster`, made by the one adapter in web/src/team-roster.ts from a plain `RosterInput`.
// `rosterInput` here fills that input from what the Team page already has.
import type { LedBefore, TeamEntry, TeamPageData, TeamSession, UpdateKind } from "./team-contract.ts";
import { organizedInput } from "./team-organized.ts";
import { type Presence, presenceName, type Roster, type RosterInput, type RosterSession, type RosterWorkstream, rosterOf } from "./team-roster.ts";
import {
  type Filter,
  leaderChange,
  leaderChoices,
  leaderOthers,
  leaderState,
  needs,
  runEvent,
  runOpen,
  sessionName,
  sessionOf,
  streamName,
  streamRows,
  leaderChanged,
  missingText,
  updateText,
} from "./team-view.ts";

// ---- what the room remembers ----

/** What is shown of one project: the workstream and the session the feed is filtered to, and what was read. */
export interface RoomPlace {
  stream: string | null;
  session: string | null;
  /** The time of the newest line the owner has seen at the foot of the feed. */
  seen: number;
  /** Who led the project, as this browser saw it, oldest first: the last one leads now, or nobody does. */
  led: LedBefore[];
}
export interface RoomPrefs {
  project: string | null;
  /** The right column is shown. */
  side: boolean;
  sideWidth: number;
  places: Record<string, RoomPlace>;
}
export const ROOM_KEY = "agent-connector.team-room";
export const SIDE_WIDTH = { min: 280, max: 520, reset: 340, step: 16 } as const;
export const NO_PLACE: RoomPlace = { stream: null, session: null, seen: 0, led: [] };
/** How many leaders' times are kept: the conversation reads each one's own log. */
export const LED_KEPT = 6;
const DEFAULTS: RoomPrefs = { project: null, side: true, sideWidth: SIDE_WIDTH.reset, places: {} };
type Kept = Pick<Storage, "getItem" | "setItem">;

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

const ledKept = (kept: unknown): LedBefore[] =>
  (Array.isArray(kept) ? kept : [])
    .filter((l): l is LedBefore => !!l && typeof l.session === "string" && Number.isFinite(l.from) && (l.until === null || Number.isFinite(l.until)))
    .map((l) => ({ session: l.session, from: l.from, until: l.until }))
    .slice(-LED_KEPT);

/**
 * Who led, once the page has seen who leads now. The engine says who leads and since when, and who led a run during
 * it. It keeps no list of who led between runs, so the room keeps what it saw: an earlier leader's time ends where the
 * next one's begins, or now when nobody leads. Returns the same list when nothing changed.
 */
export function ledStep(led: readonly LedBefore[], leader: { session: string; since: number } | null, now: number): readonly LedBefore[] {
  const last = led.at(-1);
  const open = last && last.until === null ? last : null;
  if (leader ? open?.session === leader.session && open.from === leader.since : !open) return led;
  const closed = open ? [...led.slice(0, -1), { ...open, until: Math.max(open.from, leader?.since ?? now) }] : [...led];
  return (leader ? [...closed, { session: leader.session, from: leader.since, until: null }] : closed).slice(-LED_KEPT);
}

/** What this browser kept of the room, or the defaults: anything it can't read is left out, never guessed. */
export function readRoom(storage: Pick<Storage, "getItem"> | undefined): RoomPrefs {
  try {
    const kept = JSON.parse(storage?.getItem(ROOM_KEY) ?? "null");
    if (!kept || typeof kept !== "object") return DEFAULTS;
    const places: Record<string, RoomPlace> = {};
    for (const [project, p] of Object.entries((kept.places ?? {}) as Record<string, Partial<RoomPlace> | null>))
      if (p && typeof p === "object")
        places[project] = { stream: text(p.stream), session: text(p.session), seen: Number.isFinite(p.seen) ? Number(p.seen) : 0, led: ledKept(p.led) };
    const width = Number(kept.sideWidth);
    return {
      project: text(kept.project),
      side: kept.side !== false,
      sideWidth: Number.isFinite(width) ? Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, Math.round(width))) : SIDE_WIDTH.reset,
      places,
    };
  } catch {
    return DEFAULTS;
  }
}

/** Keeps it. A browser without storage keeps it for the visit only. */
export function writeRoom(storage: Kept | undefined, prefs: RoomPrefs): void {
  try {
    storage?.setItem(ROOM_KEY, JSON.stringify(prefs));
  } catch {}
}

export const placeOf = (prefs: RoomPrefs, project: string): RoomPlace => prefs.places[project] ?? NO_PLACE;
export const withPlace = (prefs: RoomPrefs, project: string, place: Partial<RoomPlace>): RoomPrefs => ({
  ...prefs,
  places: { ...prefs.places, [project]: { ...placeOf(prefs, project), ...place } },
});

/** The project the room opens on: the one remembered while it still has Team on, else the first that has. */
export const roomProject = (prefs: RoomPrefs, projects: ReadonlyArray<{ id: string }>): string | null =>
  projects.find((p) => p.id === prefs.project)?.id ?? projects[0]?.id ?? null;

// ---- who is in the team ----

const presence = (s: TeamSession): Presence => (s.open === null ? "unknown" : !s.open ? "closed" : s.working ? "running" : "open");

/**
 * The left column's data from what the page has now. A session is in the team when it leads, holds a role in the
 * project, or is named by a task of the run; an open session the engine places in the project is listed too, as
 * someone who could be given a part. Its primary workstream is the one its role is for, else the one of the task it
 * works on, else of one it reviews. A leader of the whole project belongs to no single workstream.
 */
export function rosterInput(data: TeamPageData): RosterInput {
  const rows = streamRows(data);
  const row = (id: Filter) => rows.find((r) => r.id === id);
  const live = data.tasks.filter((t) => !t.moved && t.column !== "cancelled");
  const workstreams = data.workstreams
    .filter((w) => !w.archived)
    .map((w): RosterWorkstream => {
      const tasks = live.filter((t) => t.workstream === w.id);
      const counted = row(w.id);
      return {
        id: w.id,
        name: w.name,
        purpose: w.purpose,
        hiddenFromAgents: w.hiddenFromAgents,
        tasks: {
          total: tasks.length,
          done: tasks.filter((t) => t.column === "done").length,
          blocked: tasks.filter((t) => t.column === "blocked").length,
          review: tasks.filter((t) => t.proposal && t.column !== "done").length,
        },
        note: counted?.note ?? (data.run ? "No tasks in this run" : "No tasks yet"),
        needs: counted?.needs ?? needs(data, w.id).length,
      };
    });
  const all = row(null);
  const held = data.held ?? [];
  const leading = new Set(data.leader ? [data.leader.session] : []);
  const sessions: RosterSession[] = [];
  for (const s of data.sessions) {
    const mine = live.flatMap((t) => {
      // Who does it is who holds it; the session named for it does only until someone holds it. A task that was
      // named for one session and is held by another isn't both sessions' work.
      const as = (t.holder ?? t.agent) === s.session ? "work" : t.reviewer === s.session ? "review" : null;
      return as ? [{ id: t.id, title: t.title, workstream: t.workstream, as, column: t.column } as const] : [];
    });
    const roles = held.filter((h) => h.session === s.session);
    const leader = leading.has(s.session);
    const placed = data.candidates?.includes(s.session) ?? false;
    if (!leader && !roles.length && !mine.length && !(placed && s.open)) continue;
    const state = presence(s);
    const doing = mine.find((t) => t.as === "work" && t.column === "in_progress") ?? mine.find((t) => t.as === "work" && t.column === "blocked");
    // A proposal that has its verdict isn't being reviewed any more, though it waits until the task is confirmed.
    const reviewing = mine.find((t) => {
      const proposal = t.as === "review" ? live.find((x) => x.id === t.id)?.proposal : null;
      return proposal != null && proposal.verdict === null;
    });
    const scoped = roles.find((r) => r.workstream !== null)?.workstream ?? (leader ? (data.leader?.scope ?? null) : null);
    const primary =
      leader && data.leader?.scope === null
        ? null
        : (scoped ?? doing?.workstream ?? mine.find((t) => t.as === "work")?.workstream ?? reviewing?.workstream ?? mine[0]?.workstream ?? null);
    const also = new Map<string, "work" | "review">();
    for (const t of mine) if (t.workstream && t.workstream !== primary && !also.has(t.workstream)) also.set(t.workstream, t.as);
    const role = leader
      ? "Leader"
      : (roles[0]?.label ??
        (mine.some((t) => t.as === "work")
          ? mine.some((t) => t.as === "review")
            ? "Worker and reviewer"
            : "Worker"
          : mine.length
            ? "Reviewer"
            : "In this project"));
    const activity =
      state === "closed" || state === "unknown"
        ? presenceName(state)
        : doing
          ? `${doing.column === "blocked" ? "Blocked on" : "Working on"} “${doing.title}”`
          : reviewing
            ? `Reviewing “${reviewing.title}”`
            : presenceName(state);
    sessions.push({
      session: s.session,
      agent: s.agent,
      name: sessionName(data, s.session),
      state,
      leader,
      role,
      activity,
      place: { workstream: primary },
      whole: (leader && data.leader?.scope === null) || roles.some((r) => r.workstream === null),
      also: [...also].map(([workstream, as]) => ({ workstream, as })),
      tasks: mine,
    });
  }
  return { workstreams, all: { note: all?.note ?? "No tasks yet", needs: all?.needs ?? 0, done: all?.done ?? 0, total: all?.total ?? 0 }, sessions };
}

/** The left column for the page as it stands now: the adapter (web/src/team-roster.ts), fed from the page's own data. */
export function roster(data: TeamPageData): Roster {
  const input = rosterInput(data);
  return rosterOf(data.organization ? organizedInput(input, data.organization, (s) => sessionName(data, s), data.outside) : input);
}

// ---- what the owner wrote here ----

/**
 * A message typed in the room. The engine keeps no record of who wrote into a session's conversation, so this
 * browser's own record is what lets the feed call it the owner's. `sending`: not answered yet. `failed`: the engine
 * refused it or didn't answer, and it may not have been sent. The others are the engine's word on the delivery.
 */
export interface SentMessage {
  /** The delivery's id once the engine took it; a local one until then, and for one that failed. */
  id: string;
  session: string;
  text: string;
  at: number;
  state: "sending" | "waiting" | "taken" | "started" | "refused" | "failed";
  reason?: string;
}
export const SENT_KEY = "agent-connector.team-sent";
export const SENT_KEPT = 100;

export function readSent(storage: Pick<Storage, "getItem"> | undefined, project: string): SentMessage[] {
  try {
    const kept = JSON.parse(storage?.getItem(SENT_KEY) ?? "null")?.[project];
    if (!Array.isArray(kept)) return [];
    return kept.filter(
      (m): m is SentMessage =>
        !!m && typeof m.id === "string" && typeof m.session === "string" && typeof m.text === "string" && Number.isFinite(m.at) && typeof m.state === "string",
    );
  } catch {
    return [];
  }
}
export function writeSent(storage: (Kept & Pick<Storage, "getItem">) | undefined, project: string, sent: readonly SentMessage[]): void {
  try {
    const all = JSON.parse(storage?.getItem(SENT_KEY) ?? "null");
    const next = { ...(all && typeof all === "object" ? all : {}), [project]: sent.slice(-SENT_KEPT) };
    storage?.setItem(SENT_KEY, JSON.stringify(next));
  } catch {}
}

export type SentEvent =
  | { type: "send"; local: string; session: string; text: string; at: number }
  | { type: "accepted"; local: string; id: string }
  | { type: "status"; id: string; state: "waiting" | "taken" | "started" | "refused"; reason?: string }
  | { type: "failed"; local: string; reason: string }
  | { type: "dismiss"; id: string };

/** The record after one thing happened to a message. Nothing is ever sent twice from here: a retry is a new message. */
export function sentStep(sent: readonly SentMessage[], e: SentEvent): SentMessage[] {
  if (e.type === "send") return [...sent, { id: e.local, session: e.session, text: e.text, at: e.at, state: "sending" }];
  if (e.type === "dismiss") return sent.filter((m) => m.id !== e.id);
  return sent.map((m) => {
    if (e.type === "accepted") return m.id === e.local ? { ...m, id: e.id, state: "waiting" } : m;
    if (e.type === "failed") return m.id === e.local ? { ...m, state: "failed", reason: e.reason } : m;
    // A delivery that began never goes back to waiting: checks can answer out of order.
    if (m.id !== e.id || m.state === "started" || m.state === "refused") return m;
    return { ...m, state: e.state, ...(e.reason !== undefined && { reason: e.reason }) };
  });
}

/** Which messages are still followed: the engine has them, hasn't said how they ended, and they aren't old. */
export const followed = (sent: readonly SentMessage[], now: number): SentMessage[] =>
  sent.filter((m) => (m.state === "waiting" || m.state === "taken") && now - m.at < FOLLOWED_FOR);
/** How long a delivery is asked after. An engine that restarted no longer knows it, and nothing more will be said of it. */
export const FOLLOWED_FOR = 10 * 60_000;

const SENT_NOTE: Record<SentMessage["state"], string> = {
  sending: "Sending…",
  waiting: "Sent. Waiting for the leader to pick it up…",
  taken: "Queued. It goes in when the leader's current turn ends.",
  started: "Delivered",
  refused: "Not delivered",
  failed: "Not sent",
};
export const sentNote = (m: Pick<SentMessage, "state" | "reason">): string =>
  m.state === "refused" || m.state === "failed" ? `${SENT_NOTE[m.state]}${m.reason ? `: ${m.reason}` : "."}` : SENT_NOTE[m.state];

const same = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
/** How long before its own record a conversation's line may be dated and still be that message: two clocks differ. */
const CLOCK_SLACK = 2 * 60_000;
const MATCH_WITHIN = 24 * 60 * 60_000;

/**
 * Which lines of the leaders' conversations are messages the owner sent from here, and which sent messages no line
 * stands for yet. Each record matches one line at most: the first with its text, to its session, from its time on.
 */
export function matchSent(entries: readonly TeamEntry[], sent: readonly SentMessage[]): { mine: Map<string, SentMessage>; pending: SentMessage[] } {
  const mine = new Map<string, SentMessage>();
  const left = [...sent].sort((a, b) => a.at - b.at);
  for (const e of entries) {
    if (e.kind !== "to-leader") continue;
    const at = left.findIndex(
      (m) =>
        m.state !== "failed" &&
        (e.session === undefined || m.session === e.session) &&
        same(m.text, e.text) &&
        e.at >= m.at - CLOCK_SLACK &&
        e.at <= m.at + MATCH_WITHIN,
    );
    if (at < 0) continue;
    mine.set(e.id, left[at]);
    left.splice(at, 1);
  }
  return { mine, pending: left };
}

// ---- the feed ----

type Update = Extract<TeamEntry, { kind: "update" }>;
export type FeedItem =
  /** The owner's own words: a run's goal, or a message sent from this page. `sent`: how its delivery stands. */
  | { kind: "owner"; id: string; at: number; text: string; goal: boolean; to: string | null; sent: SentMessage | null }
  /** Something written to the leader that nothing says the owner wrote. */
  | { kind: "note"; id: string; at: number; text: string; to: string | null }
  | { kind: "said"; id: string; at: number; session: string; text: string }
  /** One session's report, with the earlier ones it replaces folded under it. */
  | { kind: "update"; id: string; at: number; entry: Update; earlier: Update[]; needsOwner: boolean }
  /** Agent Connector's own line: the run began, the plan was approved, the leader changed. */
  | { kind: "line"; id: string; at: number; text: string; plan: boolean }
  /** Everything after it arrived since the owner last read to the end. */
  | { kind: "unread"; id: "unread"; at: number; count: number };

export interface FeedFilter {
  stream: Filter;
  session: string | null;
  /** Words to find, in what was said and in who said it. */
  text: string;
}
export const NO_FILTER: FeedFilter = { stream: null, session: null, text: "" };
export const filtered = (f: FeedFilter): boolean => f.stream !== null || f.session !== null || f.text.trim() !== "";

/** An update that only repeats or supersedes the one before it from the same session about the same task. */
const supersedes = (next: Update, last: Update): boolean =>
  next.session === last.session &&
  next.task === last.task &&
  next.did === last.did &&
  (next.did === "progress" || updateText(next).summary === updateText(last).summary);

const STATUS: Record<UpdateKind, { label: string; tone: "neutral" | "info" | "success" | "warning" }> = {
  progress: { label: "Progress", tone: "neutral" },
  blocked: { label: "Blocked", tone: "warning" },
  proposed: { label: "Ready for review", tone: "info" },
  approved: { label: "Approved", tone: "success" },
  "changes-requested": { label: "Changes requested", tone: "warning" },
};
/** The one word beside an update: what Agent Connector recorded that the session did. */
export const updateStatus = (did: UpdateKind) => STATUS[did];

/** The part a session had in what it sent: Agent Connector's record of what it did says it. */
export function partIn(data: { leader: { session: string } | null }, entry: Pick<Update, "session" | "did">): string {
  if (data.leader?.session === entry.session) return "Leader";
  return entry.did === "approved" || entry.did === "changes-requested" ? "Reviewer" : "Worker";
}

/**
 * The feed: the page's one conversation, as it is drawn. What the owner sent from here is theirs; an update that
 * only replaces the one before it from the same session, about the same task, is folded under the newer one; a line
 * of Agent Connector's that repeats the one before it is dropped. A workstream's filter keeps that workstream's
 * updates with what was said to and by the leader; a session's keeps what that session said and what was written
 * to it. `seen` puts a mark before what arrived since, unless the owner wrote it.
 */
export function feed(data: TeamPageData, filter: FeedFilter = NO_FILTER, sent: readonly SentMessage[] = [], seen = Number.POSITIVE_INFINITY): FeedItem[] {
  const { mine, pending } = matchSent(data.conversation, sent);
  const waiting = new Set([...needs(data, null).flatMap((n) => ("task" in n ? [n.task] : [])), ...(data.outside ?? []).map((t) => t.id)]);
  const card = data.card?.plan.id;
  const out: FeedItem[] = [];
  const only = filter.session;
  for (const e of data.conversation) {
    if (e.kind === "update") {
      if (filter.stream !== null && e.workstream !== filter.stream) continue;
      if (only !== null && e.session !== only) continue;
      const last = out.at(-1);
      if (last?.kind === "update" && supersedes(e, last.entry)) {
        out[out.length - 1] = { ...last, id: e.id, at: e.at, entry: e, earlier: [...last.earlier, last.entry] };
        continue;
      }
      out.push({ kind: "update", id: e.id, at: e.at, entry: e, earlier: [], needsOwner: e.task !== null && waiting.has(e.task) });
    } else if (e.kind === "owner") {
      if (only === null) out.push({ kind: "owner", id: e.id, at: e.at, text: e.text, goal: true, to: null, sent: null });
    } else if (e.kind === "to-leader") {
      if (only !== null && e.session !== only) continue;
      const record = mine.get(e.id);
      if (record) out.push({ kind: "owner", id: e.id, at: e.at, text: e.text, goal: false, to: e.session ?? null, sent: { ...record, state: "started" } });
      else out.push({ kind: "note", id: e.id, at: e.at, text: e.text, to: e.session ?? null });
    } else if (e.kind === "leader-said") {
      if (only === null || e.session === only) out.push({ kind: "said", id: e.id, at: e.at, session: e.session, text: e.text });
    } else if (only === null) {
      const text = e.kind === "leader-changed" ? leaderChanged(data, e.to) : e.kind === "missing" ? missingText(data, e) : runEvent(e.event);
      const last = out.at(-1);
      if (last?.kind === "line" && last.text === text) continue;
      out.push({ kind: "line", id: e.id, at: e.at, text, plan: e.kind === "run" && e.event === "plan-proposed" && e.id === `plan:${card}` });
    }
  }
  // What no line of a conversation stands for yet: still on its way, or never arrived.
  for (const m of pending) {
    if (only !== null && m.session !== only) continue;
    // One that was delivered and isn't in the conversation that was read belongs to a part of it that isn't shown.
    if (m.state === "started" && data.conversation.length > 0 && m.at < data.conversation[0].at) continue;
    // The feed keeps the order it was put together in (oneConversation): the message goes before the first later line.
    const later = out.findIndex((i) => i.at > m.at);
    out.splice(later < 0 ? out.length : later, 0, { kind: "owner", id: `sent:${m.id}`, at: m.at, text: m.text, goal: false, to: m.session, sent: m });
  }
  const words = filter.text.trim().toLowerCase();
  const found = words
    ? out.filter((i) => {
        const said =
          i.kind === "update"
            ? `${updateText(i.entry).summary} ${i.entry.original ?? ""} ${sessionName(data, i.entry.session)} ${streamName(data, i.entry.workstream)}`
            : i.kind === "unread"
              ? ""
              : i.text;
        const who = i.kind === "said" ? sessionName(data, i.session) : "";
        return `${said} ${who}`.toLowerCase().includes(words);
      })
    : out;
  // The mark stands before the first line that is new and not the owner's own.
  const first = found.findIndex((i) => i.at > seen && i.kind !== "owner");
  // Someone who never read here has no "since": the whole conversation is new to them, and nothing marks that.
  if (first >= 0 && seen > 0) {
    const count = found.slice(first).filter((i) => i.kind !== "owner").length;
    found.splice(first, 0, { kind: "unread", id: "unread", at: found[first].at, count });
  }
  return found;
}

/** The time of the feed's last line, which reading to the end marks as seen. */
export const feedEnd = (items: readonly FeedItem[]): number => items.reduce((max, i) => Math.max(max, i.at), 0);

/** How many lines arrived since `seen`, the owner's own apart: what "jump to latest" counts. */
export const unreadCount = (items: readonly FeedItem[], seen: number): number =>
  items.filter((i) => i.at > seen && i.kind !== "owner" && i.kind !== "unread").length;

/** How much of a long answer the feed shows before it is opened. */
const BRIEF_CHARS = 900;
const BRIEF_LINES = 12;
/** A long text's beginning, cut at a line or a word, with an ellipsis; a short one whole. */
export function brief(text: string): string {
  const lines = text.split(/\r?\n/);
  if (text.length <= BRIEF_CHARS && lines.length <= BRIEF_LINES) return text;
  const head = lines.slice(0, BRIEF_LINES).join("\n");
  if (head.length <= BRIEF_CHARS) return `${head.trimEnd()}…`;
  const cut = head.slice(0, BRIEF_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space >= BRIEF_CHARS - 80 ? space : BRIEF_CHARS).trimEnd()}…`;
}

// ---- the composer ----

export interface Recipient {
  /** The session a message goes to, or null when nobody leads. */
  session: string | null;
  name: string;
  /** Null when a message can be written; else why not, and what the owner can do about it. */
  blocked: null | { why: string; fix: "choose-leader" | "open-session" | null };
}

/**
 * Who the composer writes to: the leader that stands now, of the open run or of the project. A message goes into
 * that session's own conversation, as one typed there would. It is never a run's goal and never an approval.
 */
export function recipient(data: TeamPageData): Recipient {
  if (!data.leader) return { session: null, name: "the leader", blocked: { why: "Nobody leads yet. Choose a leader to write to.", fix: "choose-leader" } };
  const s = sessionOf(data, data.leader.session);
  const name = sessionName(data, data.leader.session);
  if (s?.open === false)
    return {
      session: data.leader.session,
      name,
      blocked: { why: `${name} is closed. Agent Connector doesn't open it: open it in its own app, or choose another leader.`, fix: "choose-leader" },
    };
  if (s?.replies === false)
    return {
      session: data.leader.session,
      name,
      blocked: { why: `Agent Connector can't write to ${name} from here. Write in its own conversation.`, fix: "open-session" },
    };
  return { session: data.leader.session, name, blocked: null };
}

/** Texts that fill the composer. Nothing is sent until the owner sends it, and each can be edited first. */
export function quickPrompts(data: TeamPageData): Array<{ id: string; label: string; text: string }> {
  const open = runOpen(data);
  return [
    { id: "status", label: "Ask for a status summary", text: "Give me a short status summary: what is done, what is in progress, and what is blocked." },
    { id: "blockers", label: "Ask what is blocked", text: "What is blocked right now, and what do you need from me to unblock it?" },
    ...(open
      ? [
          {
            id: "review",
            label: "Ask for an independent review",
            text: "Ask an independent reviewer to review the work that is ready, and tell me the verdict.",
          },
          { id: "priorities", label: "Change priorities", text: "Change of priorities: " },
        ]
      : [
          {
            id: "plan",
            label: "Ask what a next run should cover",
            text: "What should the next run cover? Propose the workstreams and the tasks you would plan.",
          },
        ]),
  ];
}

// ---- the leader, from the header ----

export interface LeaderOption {
  session: string;
  name: string;
  /** Leads now. */
  current: boolean;
  /** What choosing it sends, or null where it can't be chosen. */
  action: Exclude<ReturnType<typeof leaderChange>, null | { label: null }>["action"] | null;
  /** Under its name: what it is, or why it can't lead. */
  help: string;
  /** A session with no part in the project yet: the engine checks it when it is chosen. */
  other: boolean;
}

/** Everyone the header's menu offers: who leads, who could, and who can't with the engine's reason. */
export function leaderOptions(data: TeamPageData): LeaderOption[] {
  const state = leaderState(data);
  const option = (session: string, other: boolean): LeaderOption => {
    const s = sessionOf(data, session) ?? data.others.find((o) => o.session === session);
    const current = data.leader?.session === session;
    const change = leaderChange(data, session);
    const presence = s?.open === false ? "Closed" : s?.open === null || !s ? "Not listed now" : s.working ? "Working" : "Available";
    const name = s ? sessionName({ sessions: [s] }, session) : sessionName(data, session);
    if (current) return { session, name, current, action: change && change.label !== null ? change.action : null, help: `Leads now · ${state.label}`, other };
    if (change && change.label === null) return { session, name, current, action: null, help: change.why, other };
    return { session, name, current, action: change?.action ?? null, help: other ? `${presence} · checked when chosen` : presence, other };
  };
  const listed = leaderChoices(data);
  const seen = new Set<string>();
  const out: LeaderOption[] = [];
  for (const session of [...(data.leader ? [data.leader.session] : []), ...listed]) {
    if (seen.has(session)) continue;
    seen.add(session);
    out.push(option(session, false));
  }
  for (const o of leaderOthers(data)) if (!seen.has(o.session)) out.push(option(o.session, true));
  return out;
}
