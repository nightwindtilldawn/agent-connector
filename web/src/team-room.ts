// The Team room's own rules, with nothing of the browser in them: who is in the team and where (the left column),
// the one feed (grouping, deduplication, filters, what is unread), what the owner wrote from this page and how each
// message stands, who the composer writes to, and who can be made leader from the header.
//
// The left column reads a `Roster`, made by the one adapter in web/src/team-roster.ts from a plain `RosterInput`.
// `rosterInput` here fills that input from what the Team page already has.
import type { BackgroundEvent } from "../../src/api-types.ts";
import { backgroundWords } from "./background-task.ts";
import type { TeamEntry, TeamPageData, TeamSession, TeamTarget, UpdateKind } from "./team-contract.ts";
import { organizedInput } from "./team-organized.ts";
import { type Presence, presenceName, type Roster, type RosterInput, type RosterSession, type RosterWorkstream, rosterOf } from "./team-roster.ts";
import {
  type Filter,
  hasReported,
  leaderChange,
  leaderChoices,
  leaderOthers,
  leaderState,
  needs,
  pressOn,
  reportWords,
  runEvent,
  runOpen,
  runProgress,
  sessionName,
  sessionOf,
  sessionParts,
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
  /**
   * One agent's sessions together: the feed keeps what any of them said and what was written to any of them, in the
   * order it happened, each line under the session it is from. Left out or null: every agent's.
   */
  agent?: string | null;
  /**
   * With `agent`: the group of the left column its row was pressed in (a workstream's id, or the column's own names
   * for the whole project and for sessions not organized yet). Two groups can stand for no workstream at all, and an
   * agent's row in one shows that group's sessions only.
   */
  group?: string | null;
  /** The time of the newest line the owner has seen at the foot of the feed. */
  seen: number;
  seenByStream?: Record<string, number>;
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
export const NO_PLACE: RoomPlace = { stream: null, session: null, seen: 0 };
const DEFAULTS: RoomPrefs = { project: null, side: true, sideWidth: SIDE_WIDTH.reset, places: {} };
type Kept = Pick<Storage, "getItem" | "setItem">;

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/**
 * What this browser kept of the room, or the defaults: anything it can't read is left out, never guessed. Who led and
 * when is never kept here: the conversation goes by the engine's record of it alone (web/src/team-compose.ts).
 */
export function readRoom(storage: Pick<Storage, "getItem"> | undefined): RoomPrefs {
  try {
    const kept = JSON.parse(storage?.getItem(ROOM_KEY) ?? "null");
    if (!kept || typeof kept !== "object") return DEFAULTS;
    const places: Record<string, RoomPlace> = {};
    for (const [project, p] of Object.entries((kept.places ?? {}) as Record<string, Partial<RoomPlace> | null>))
      if (p && typeof p === "object")
        places[project] = {
          stream: text(p.stream),
          session: text(p.session),
          ...(text(p.agent) && { agent: text(p.agent), ...(text(p.group) && { group: text(p.group) }) }),
          seen: Number.isFinite(p.seen) ? Number(p.seen) : 0,
          ...(p.seenByStream &&
            typeof p.seenByStream === "object" && { seenByStream: Object.fromEntries(Object.entries(p.seenByStream).filter(([, at]) => Number.isFinite(at))) }),
        };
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

/** Stores it. A browser without storage keeps it for the visit only. Only `changeRoom` writes with it. */
export function writeRoom(storage: Kept | undefined, prefs: RoomPrefs): void {
  try {
    storage?.setItem(ROOM_KEY, JSON.stringify(prefs));
  } catch {}
}

/**
 * Keeps one change of one window. The browser's copy is every window's: what it holds now is read again, and only
 * what the change names is put into it. A window never writes back the whole of what it read earlier, which would
 * undo what another window kept since: the project it opened, how far the owner read there, its filter. What a window
 * shows is its own, and is changed beside this (web/src/TeamPage.tsx).
 */
export function changeRoom(storage: Kept | undefined, change: (stored: RoomPrefs) => RoomPrefs): void {
  const stored = readRoom(storage);
  const next = change(stored);
  if (next !== stored) writeRoom(storage, next);
}

export const placeOf = (prefs: RoomPrefs, project: string): RoomPlace => prefs.places[project] ?? NO_PLACE;
export const withPlace = (prefs: RoomPrefs, project: string, place: Partial<RoomPlace>): RoomPrefs => ({
  ...prefs,
  places: { ...prefs.places, [project]: { ...placeOf(prefs, project), ...place } },
});

export const seenIn = (place: RoomPlace, stream: Filter) => (stream === null ? place.seen : (place.seenByStream?.[stream] ?? 0));

/** Reading a thread doesn't acknowledge another one, even when two windows are open. */
export function readTo(prefs: RoomPrefs, project: string, end: number, stream: Filter = null): RoomPrefs {
  const place = placeOf(prefs, project);
  if (end <= seenIn(place, stream)) return prefs;
  return withPlace(prefs, project, stream === null ? { seen: end } : { seenByStream: { ...place.seenByStream, [stream]: end } });
}

/**
 * What a window shows once another window kept something: how far the owner read there is read here as well. The
 * other window's filter, columns and project are its own view, and change nothing here.
 */
export const seenElsewhere = (mine: RoomPrefs, stored: RoomPrefs): RoomPrefs =>
  Object.entries(stored.places).reduce(
    (now, [project, place]) =>
      Object.entries(place.seenByStream ?? {}).reduce((next, [stream, at]) => readTo(next, project, at, stream), readTo(now, project, place.seen)),
    mine,
  );

/** The project the room opens on: the one remembered while it still has Team on, else the first that has. */
export const roomProject = (prefs: RoomPrefs, projects: ReadonlyArray<{ id: string }>): string | null =>
  projects.find((p) => p.id === prefs.project)?.id ?? projects[0]?.id ?? null;

// ---- who is in the team ----

const NONE: ReadonlySet<string> = new Set();

/**
 * The workstreams that hold words of the owner's nobody was sent: a draft in the field, or a message that didn't go
 * through or of which that isn't known. Such a one stays in the left column when it is archived, in another window or
 * by a leader: its draft can be reached nowhere else, and "Edit it" takes a message back to where it was written.
 */
export const unsentIn = (data: TeamPageData, draftOf: (stream: string) => unknown, sent: readonly SentMessage[]): ReadonlySet<string> =>
  new Set(
    data.workstreams
      .map((w) => w.id)
      .filter((id) => {
        const draft = draftOf(id);
        return (typeof draft === "string" && draft.trim() !== "") || sent.some((m) => m.stream === id && undelivered(m));
      }),
  );

const presence = (s: TeamSession): Presence =>
  s.open === null ? "unknown" : !s.open ? "closed" : s.working ? "running" : s.state === "running" ? "silent" : "open";

/**
 * The left column's data from what the page has now. A session is in the team when it leads, holds a role in the
 * project, is named by a task of the run, or is in the open run by the engine's own word (`run.sessions.now`: also
 * whoever was offered a task and hasn't answered, and whoever reviews one without being named for it), open or
 * closed; an open session the engine places in the project is listed too, as someone who could be given a part. Its
 * primary workstream is the one its role is for, else the one of the task it works on, else of one it reviews, else of
 * one it was offered. A leader of the whole project belongs to no single workstream. An archived workstream is listed
 * while the run still has something in it, as the filter always listed it, and while it is one of `kept`: the owner
 * wrote something there that isn't sent (`unsentIn`).
 */
export function rosterInput(data: TeamPageData, kept: ReadonlySet<string> = NONE): RosterInput {
  const rows = streamRows(data);
  const row = (id: Filter) => rows.find((r) => r.id === id);
  const members = data.streams?.flatMap((s) => s.tasks) ?? data.tasks;
  // Who is named for a task is separate from whether it counts as done.
  const live = members.filter((t) => !t.moved && t.column !== "cancelled");
  // A task that was claimed is said to be worked on once its session has reported on it, as in its own row.
  const reported = (id: string) => live.some((t) => t.id === id && hasReported(data, t));
  const workstreams = data.workstreams
    .filter((w) => !w.archived || row(w.id) !== undefined || kept.has(w.id) || data.streams?.some((s) => s.scope === w.id && s.run))
    .map((w): RosterWorkstream => {
      const counted = row(w.id);
      const active = data.streams?.find((s) => s.scope === w.id)?.run;
      const {
        total,
        done,
        blocked,
        review,
        note: summary,
      } = runProgress(
        data.streams ? (active ?? null) : data.run,
        members.filter((t) => t.workstream === w.id),
      );
      const note = data.streams
        ? !active
          ? "No run"
          : active.state === "ended"
            ? "Ended"
            : active.state === "paused"
              ? "Paused"
              : total
                ? summary
                : active.latestPlan?.state === "proposed"
                  ? "Plan waiting"
                  : "Running"
        : (counted?.note ?? (data.run ? "No tasks in this run" : "No tasks yet"));
      return {
        id: w.id,
        name: w.name,
        purpose: w.purpose,
        hiddenFromAgents: w.hiddenFromAgents,
        tasks: { total, done, blocked, review },
        note: w.archived ? `${note} · archived` : note,
        needs: data.streams?.find((s) => s.scope === w.id)?.attention.length ?? counted?.needs ?? needs(data, w.id).length,
      };
    });
  const all = row(null);
  const held = data.held ?? [];
  const leading = new Set(
    data.execution?.mode === "workstreams" ? data.execution.targets.flatMap((t) => (t.session ? [t.session] : [])) : data.leader ? [data.leader.session] : [],
  );
  // Who is in the open run is the engine's to say. A session it names that nothing else lists is in the team all the same.
  const inRun = new Set(data.streams?.flatMap((s) => s.run?.sessions?.now ?? []) ?? (runOpen(data) ? (data.run?.sessions?.now ?? []) : []));
  const offers = Object.values(data.taskStates ?? {}).flatMap((w) => (w.offer?.state === "pending" ? [{ to: w.offer.to, task: w.task }] : []));
  const unlisted = [...inRun]
    .filter((key) => !sessionOf(data, key))
    .map(
      (key): TeamSession => ({ session: key, agent: key.split(":")[0], agentName: key.split(":")[0], title: null, open: null, working: false, trust: null }),
    );
  const sessions: RosterSession[] = [];
  for (const s of [...data.sessions, ...unlisted]) {
    const mine = live.flatMap((t) => {
      // Who does it is who holds it; the session named for it does only until someone holds it. A task that was
      // named for one session and is held by another isn't both sessions' work.
      const as = (t.holder ?? t.agent) === s.session ? "work" : t.reviewer === s.session ? "review" : null;
      return as ? [{ id: t.id, title: t.title, workstream: t.workstream, as, column: t.column } as const] : [];
    });
    const roles = held.filter((h) => h.session === s.session);
    const leader = leading.has(s.session);
    const placed = data.candidates?.includes(s.session) ?? false;
    if (!leader && !roles.length && !mine.length && !inRun.has(s.session) && !(placed && s.open)) continue;
    const state = presence(s);
    const offered = live.find((t) => offers.some((o) => o.to === s.session && o.task === t.id));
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
        : (scoped ??
          doing?.workstream ??
          mine.find((t) => t.as === "work")?.workstream ??
          reviewing?.workstream ??
          mine[0]?.workstream ??
          offered?.workstream ??
          null);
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
            : offered
              ? "Offered a task"
              : inRun.has(s.session)
                ? "In this run"
                : "In this project"));
    const activity =
      state === "closed" || state === "unknown"
        ? presenceName(state)
        : doing
          ? // One that is open with no turn on isn't at it now: what it has is said, and no more.
            `${doing.column === "blocked" ? "Blocked on" : !reported(doing.id) ? "Claimed" : state === "open" ? "Has" : "Working on"} “${doing.title}”`
          : reviewing
            ? `Reviewing “${reviewing.title}”`
            : offered
              ? `Offered “${offered.title}”`
              : presenceName(state);
    sessions.push({
      session: s.session,
      agent: s.agent,
      name: sessionName(data, s.session),
      ...sessionParts(data, s.session),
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
  return {
    workstreams,
    all: {
      note: data.streams ? `${data.streams.filter((s) => s.run && s.run.state !== "ended").length} open runs` : (all?.note ?? "No tasks yet"),
      needs: data.streams ? workstreams.reduce((sum, w) => sum + w.needs, 0) : (all?.needs ?? 0),
      done: all?.done ?? 0,
      total: all?.total ?? 0,
    },
    sessions,
  };
}

/** The left column for the page as it stands now: the adapter (web/src/team-roster.ts), fed from the page's own data. */
export function roster(data: TeamPageData, kept?: ReadonlySet<string>): Roster {
  const input = rosterInput(data, kept);
  return rosterOf(
    data.organization ? organizedInput(input, data.organization, (s) => ({ name: sessionName(data, s), ...sessionParts(data, s) }), data.outside) : input,
  );
}

// ---- what the owner wrote here ----

/**
 * A message typed in the room. The engine keeps no record of who wrote into a session's conversation, so this
 * browser's own record is what lets the feed call it the owner's. `sending`: not answered yet. `failed`: it was not
 * sent, by the engine's own word: it answered the request with a refusal. `unknown`: it may have been sent, and
 * nothing here can say: the request left and its answer never came or couldn't be read, the page went away before the
 * engine answered, or the engine no longer knows the delivery. The others are the engine's word on the delivery.
 */
export interface SentMessage {
  /** Scoped retries must still be to the original run, designation and epoch. */
  target?: TeamTarget;
  /**
   * It was written to the leader of a project with one run, and this is what it said of itself then: the project, the
   * run that was open or none, and the leader's designation. It is sent again only while all of that still stands. A
   * record without it, and without `target` and `direct`, is an earlier version's: what it was written to isn't known.
   */
  leading?: LedAs;
  /** It was written to the session as itself, with the engine's stamp for it then: sent again only to the same session, as it still is. */
  direct?: Direct;
  /** What the owner looked at when they sent it, in the page's words: "All workstreams", a workstream's name, a session's. */
  from?: string;
  /** The recipient's part and its place as the row over the field named them then: "Reviewer", "Checkout". */
  role?: string;
  place?: string;
  stream?: string;
  /** The delivery's id once the engine took it; a local one until then, and for one that failed. */
  id: string;
  session: string;
  text: string;
  at: number;
  state: "sending" | "waiting" | "taken" | "started" | "refused" | "failed" | "unknown";
  reason?: string;
}
/** As what a message's session was written to, and how the row named it: kept with the message from the moment it is sent. */
type WrittenAs = Pick<SentMessage, "target" | "leading" | "direct" | "role" | "place">;
const writtenAs = (m: WrittenAs): WrittenAs => ({
  ...(m.target && { target: m.target }),
  ...(m.leading && { leading: m.leading }),
  ...(m.direct && { direct: m.direct }),
  ...(m.role && { role: m.role }),
  ...(m.place && { place: m.place }),
});
export const SENT_KEY = "agent-connector.team-sent";
export const SENT_KEPT = 100;

export function readSent(storage: Pick<Storage, "getItem"> | undefined, project: string): SentMessage[] {
  try {
    const kept = JSON.parse(storage?.getItem(SENT_KEY) ?? "null")?.[project];
    if (!Array.isArray(kept)) return [];
    return kept
      .filter(
        (m): m is SentMessage =>
          !!m &&
          (m.stream === undefined || typeof m.stream === "string") &&
          (m.from === undefined || typeof m.from === "string") &&
          (m.direct === undefined || (!!m.direct && typeof m.direct.project === "string" && typeof m.direct.stamp === "string")) &&
          typeof m.id === "string" &&
          typeof m.session === "string" &&
          typeof m.text === "string" &&
          Number.isFinite(m.at) &&
          typeof m.state === "string",
      )
      .map(readable);
  } catch {
    return [];
  }
}

const ledAs = (v: unknown): v is LedAs => {
  const l = v as Partial<Record<keyof LedAs, unknown>> | null;
  return (
    !!l &&
    typeof l === "object" &&
    typeof l.project === "string" &&
    (l.run === null || typeof l.run === "string") &&
    (l.designation === undefined || typeof l.designation === "string")
  );
};
/**
 * A record as it is used: what was added to it later is taken only where it reads as what it is. A record whose
 * `leading`, `role` or `place` is something else keeps its words and loses that: it is then one whose recipient isn't
 * known as it was, which is asked about before anything is sent again, and never one that matches.
 */
function readable(m: SentMessage): SentMessage {
  if (
    (m.leading === undefined || ledAs(m.leading)) &&
    (m.role === undefined || typeof m.role === "string") &&
    (m.place === undefined || typeof m.place === "string")
  )
    return m;
  const { leading, role, place, ...rest } = m;
  return { ...rest, ...(ledAs(leading) && { leading }), ...(typeof role === "string" && { role }), ...(typeof place === "string" && { place }) };
}
/**
 * Keeps one thing that happened to one message. The browser's record is every window's: it is read again, the one
 * event is applied to it by the message's id (`sentStep`), and that is stored. A window never writes back a list it
 * read earlier: another window's message that wasn't sent, with its words and the reason, would be gone with the next
 * delivery update here, and the engine has no copy of it. Answers the project's record as it is stored now, or null
 * where the browser kept nothing of this (it has no storage, or the storage is full): the record then lasts for the
 * visit, in the window that made it.
 */
export function changeSent(storage: (Kept & Pick<Storage, "getItem">) | undefined, project: string, e: SentEvent): SentMessage[] | null {
  if (!storage) return null;
  try {
    let all: unknown = null;
    try {
      all = JSON.parse(storage.getItem(SENT_KEY) ?? "null");
    } catch {}
    const next = sentStep(readSent(storage, project), e).slice(-SENT_KEPT);
    storage.setItem(SENT_KEY, JSON.stringify({ ...(all && typeof all === "object" && !Array.isArray(all) ? all : {}), [project]: next }));
    return next;
  } catch {
    return null;
  }
}

export type SentEvent =
  | ({ type: "send"; local: string; session: string; text: string; at: number } & Pick<SentMessage, "stream" | "from" | keyof WrittenAs>)
  | { type: "accepted"; local: string; id: string }
  | { type: "status"; id: string; state: "waiting" | "taken" | "started" | "refused"; reason?: string }
  /** The engine answered the request with a refusal: nothing was sent. */
  | { type: "failed"; local: string; reason: string }
  /** The request left, and no answer that can be read came back: it may have been sent. A late answer still counts. */
  | { type: "unanswered"; local: string; reason: string }
  /** The engine no longer knows the delivery, so nothing more will be said of it. */
  | { type: "lost"; id: string }
  | { type: "dismiss"; id: string };

export const LOST_SENDING =
  "The page was left before Agent Connector answered, so it isn't known here whether this was sent. Look in the session's conversation before you send it again.";
export const LOST_DELIVERY =
  "Agent Connector no longer follows this message, so it isn't known here whether it was delivered. Look in the session's conversation before you send it again.";
export const LOST_ANSWER =
  "Agent Connector's answer didn't arrive, so the message may have been sent all the same. Look in the session's conversation before you send it again.";
export const SLOW_ANSWER =
  "Agent Connector hasn't answered yet, so it isn't known here whether this was sent. Look in the session's conversation before you send it again.";
export const UNREAD_ANSWER =
  "Agent Connector took the message, but its answer couldn't be read, so its delivery can't be followed from here. Look in the session's conversation.";

/** The record after one thing happened to a message. Nothing is ever sent twice from here: a retry is a new message. */
export function sentStep(sent: readonly SentMessage[], e: SentEvent): SentMessage[] {
  if (e.type === "send")
    return [
      ...sent,
      {
        ...(e.stream && { stream: e.stream }),
        ...writtenAs(e),
        ...(e.from && { from: e.from }),
        id: e.local,
        session: e.session,
        text: e.text,
        at: e.at,
        state: "sending",
      },
    ];
  if (e.type === "dismiss") return sent.filter((m) => m.id !== e.id);
  return sent.map((m) => {
    // Also one that was given up waiting for: the answer came after all, and what was said of it meanwhile goes.
    if (e.type === "accepted")
      return m.id === e.local
        ? {
            id: e.id,
            session: m.session,
            text: m.text,
            ...(m.stream && { stream: m.stream }),
            ...writtenAs(m),
            ...(m.from && { from: m.from }),
            at: m.at,
            state: "waiting",
          }
        : m;
    if (e.type === "failed") return m.id === e.local ? { ...m, state: "failed", reason: e.reason } : m;
    // Only what still waits for its answer: one that was answered meanwhile keeps the answer.
    if (e.type === "unanswered") return m.id === e.local && m.state === "sending" ? { ...m, state: "unknown", reason: e.reason } : m;
    if (e.type === "lost") return m.id === e.id && (m.state === "waiting" || m.state === "taken") ? { ...m, state: "unknown", reason: LOST_DELIVERY } : m;
    // A delivery that began never goes back to waiting: checks can answer out of order.
    if (m.id !== e.id || m.state === "started" || m.state === "refused") return m;
    return { ...m, state: e.state, ...(e.reason !== undefined && { reason: e.reason }) };
  });
}

/**
 * The record as a page finds it when it opens. A message still `sending` is one whose answer nothing waits for any
 * more, unless this page itself is sending it (`inFlight`): the page that sent it was closed or read again first. It
 * is never left as sending, which would keep the composer from sending anything else. What became of it isn't known.
 */
export const settled = (sent: readonly SentMessage[], inFlight: ReadonlySet<string> = new Set()): SentMessage[] =>
  sent.map((m) => (m.state === "sending" && !inFlight.has(m.id) ? { ...m, state: "unknown", reason: LOST_SENDING } : m));

/**
 * Which messages are still followed: the engine has them and hasn't said how they ended. A leader's turn can last a
 * long time, and a message waits for its end, so age ends nothing: an engine that no longer knows a delivery says so,
 * and that ends it (`lost`).
 */
export const followed = (sent: readonly SentMessage[]): SentMessage[] => sent.filter((m) => m.state === "waiting" || m.state === "taken");

const SENT_NOTE: Record<SentMessage["state"], string> = {
  sending: "Sending…",
  waiting: "Sent. Waiting for the leader to pick it up…",
  taken: "Queued. Not confirmed as delivered yet.",
  started: "Delivered",
  refused: "Not delivered",
  failed: "Not sent",
  unknown: "Not known whether it was delivered",
};
/** The same in a word or two, for the line under a message. Only what the engine said went into its session is called delivered. */
export const SENT_STATE: Record<SentMessage["state"], string> = {
  sending: "Sending…",
  waiting: "Not picked up yet",
  taken: "Queued",
  started: "Delivered",
  refused: "Not delivered",
  failed: "Not sent",
  unknown: "Delivery not known",
};
/** A message that didn't go through, or of which that isn't known: the owner can send it again or take it back. */
export const undelivered = (m: Pick<SentMessage, "state">): boolean => m.state === "refused" || m.state === "failed" || m.state === "unknown";
/** How a message stands, in a line. One written to a session as itself waits for that session, which leads nothing here. */
export const sentNote = (m: Pick<SentMessage, "state" | "reason"> & Partial<Pick<SentMessage, "direct">>): string =>
  undelivered(m)
    ? `${SENT_NOTE[m.state]}${m.reason ? `: ${m.reason}` : "."}`
    : m.state === "waiting" && m.direct
      ? "Sent. Waiting for the session to pick it up…"
      : SENT_NOTE[m.state];

/**
 * A text as it is compared: two things it takes on in transport are set aside, and nothing else. How a line's end is
 * written (CR LF, or CR alone, for LF) is the same line. Line ends after its last character are no part of it: the
 * composer never sends one, and a client may add one when it records the message. Every other character counts, each
 * space, tab and blank line: an indentation can be the whole difference between two instructions.
 */
const wire = (text: string) => text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
/** Whether a line of a conversation is exactly the text that was sent. */
export const sameText = (sent: string, line: string): boolean => wire(sent) === wire(line);
const MATCH_WITHIN = 24 * 60 * 60_000;

/**
 * Which lines of the leaders' conversations are messages the owner sent from here, and which sent messages no line
 * stands for yet. A line is the owner's only where the engine itself said that the message went into that session
 * (`started`), the line is in that session's conversation with exactly the message's text (`sameText`), and it isn't
 * dated before the message was written: the same words written there earlier are somebody else's, and so is a text
 * that differs from it by a space. A message that was refused, that wasn't sent, or that still waits stands for no
 * line, and is shown as it is. Each record matches one line at most.
 */
export function matchSent(entries: readonly TeamEntry[], sent: readonly SentMessage[]): { mine: Map<string, SentMessage>; pending: SentMessage[] } {
  const mine = new Map<string, SentMessage>();
  const left = [...sent].sort((a, b) => a.at - b.at);
  for (const e of entries) {
    if (e.kind !== "to-leader") continue;
    const at = left.findIndex(
      (m) =>
        m.state === "started" &&
        m.session === e.session &&
        // One written to a session as itself carries no thread code: the line is that session's, whatever the page showed.
        (m.direct ? !e.workstream : m.stream === e.workstream) &&
        sameText(m.text, e.text) &&
        e.at >= m.at &&
        e.at <= m.at + MATCH_WITHIN,
    );
    if (at < 0) continue;
    mine.set(e.id, left[at]);
    left.splice(at, 1);
  }
  return { mine, pending: left };
}

// ---- how current the page is ----

/**
 * How current what the page shows is. The rule, in one place: the page is `current` only when
 *
 * 1. no change of its own is on its way (between sending one and its answer nothing is current, whatever is read
 *    meanwhile: a read may be answered from before the change or from after it, and the page can't tell which);
 * 2. what it shows was read by a read that began after its last change was answered (a read that began earlier may
 *    not have the change, however late its answer comes); and
 * 3. its last read was answered.
 *
 * "What it shows" is one read and nothing beside it: the run's record and the board, on which who leads outside a
 * run and every role are written, are asked for by the same read (`loadTeam` in team-source.ts), so there is no
 * second source that could be older than the first. `reading`: 1 or 2 doesn't hold. `stale`: 3 doesn't, so anything
 * may have changed, a leader the owner just chose included. Only on `current` data does the page send or change
 * anything: who leads, which run is open and how a task stands are what its controls act on.
 *
 * The changes are the whole window's and not one page's (web/src/team-window.ts): the room is taken off the page and
 * drawn again when the owner looks at another project or another view, and a change sent before that is still on its
 * way after it. So a page that is drawn while a change is on its way isn't current (1), and a page that has just been
 * drawn shows nothing that was read yet (2), whatever a page before it had read.
 *
 * The rule keeps a message from being written by what the page knows to be old. It can't know everything: a change
 * made in another window, or one whose answer was lost when the window was loaded again, is nothing this window ever
 * sent. So every message the room sends says who it is for (`Leading`), and the engine refuses it when that session
 * doesn't lead at that moment. That refusal is what keeps a message from the wrong session; this rule is what keeps
 * the owner from being refused where the page could have known.
 */
export type Fresh = "current" | "reading" | "stale";

/**
 * What the window knows of that. `writing`: changes sent and not answered yet. `wrote`: how often something happened
 * after which what was read before may be old: a change began or was answered, or the engine said that the page was
 * out of date. `read`: `wrote` as it was when the read whose answer is shown began, or `NOTHING_READ` on a page that
 * shows no answer yet.
 */
export interface Currency {
  writing: number;
  wrote: number;
  read: number;
  failed: boolean;
}
export const CURRENT: Currency = { writing: 0, wrote: 0, read: 0, failed: false };
/** `read` on a page that was just drawn: before anything that was ever written. */
export const NOTHING_READ = -1;
export type CurrencyEvent =
  /** A change is sent (`began`), or its answer came, whatever it says (`answered`). */
  | { type: "write"; phase: "began" | "answered" }
  /** A read was answered. `from`: `wrote` as it was when that read began. */
  | { type: "read"; from: number }
  | { type: "read-failed" }
  /** The room is drawn anew: what it shows is nothing yet, whatever the page before it had read. */
  | { type: "opened" }
  /** The engine refused something because what the page showed was no longer so. */
  | { type: "outdated" };

export function currencyStep(c: Currency, e: CurrencyEvent): Currency {
  if (e.type === "write") return { ...c, wrote: c.wrote + 1, writing: Math.max(0, c.writing + (e.phase === "began" ? 1 : -1)) };
  if (e.type === "outdated") return { ...c, wrote: c.wrote + 1 };
  if (e.type === "opened") return { ...c, read: NOTHING_READ, failed: false };
  if (e.type === "read-failed") return c.failed ? c : { ...c, failed: true };
  return { ...c, read: Math.max(c.read, e.from), failed: false };
}
export const freshOf = (c: Currency): Fresh => (c.failed ? "stale" : c.writing > 0 || c.read < c.wrote ? "reading" : "current");

export const STALE_WHY = "Agent Connector didn't answer, so who leads may have changed. Nothing is sent until the team has been read again.";
export const READING_WHY = "Reading the team again…";
/** Why nothing is sent or changed just now, or null on current data. */
export const heldWhy = (fresh: Fresh): string | null => (fresh === "stale" ? STALE_WHY : fresh === "reading" ? READING_WHY : null);
/** What a change that was asked for on data that isn't current is answered with. Nothing is sent. */
export const NOT_CURRENT = "The page was out of date when you pressed this, so nothing was sent. Look again, then press it again.";

/**
 * What "Send again" does with a message that didn't go through: it goes to the session it was written to, named on
 * the button, and only while that session is still who the composer writes to, by data that is current. Once another
 * session leads, or none can be written to, nothing is sent again from here: the owner takes the text back and sends
 * it to whoever leads.
 *
 * `confirm`: the message may have arrived (`unknown`), so sending it again can give the session the same instruction
 * twice. The button then asks first, in these words. Whether the same words stand in that session's conversation
 * since is said with it: that never makes the line the owner's, and it is the best there is to go by.
 */
export type Again = { session: string; label: string; confirm: string | null; leading: Leading; direct?: Direct } | { session: null; why: string };

/**
 * What a press on "Send again", or on the question it asked first, sends: the message to the session the button
 * named, as leader of the project in the run it was drawn in (`began`), and only while that is still so by data that
 * is current at the release (`now`). Nothing of it is made anew then: when a run ended, began or was replaced
 * meanwhile, or another session leads, nothing is sent.
 */
export const againAs = (
  began: Again,
  now: Again,
  m: Pick<SentMessage, "text" | "stream" | "from"> & Partial<Pick<SentMessage, "role" | "place">>,
): Outgoing | null =>
  began.session !== null &&
  now.session === began.session &&
  (began.direct ? now.direct?.stamp === began.direct.stamp : !now.direct && sameLeader(now.leading, began.leading))
    ? {
        ...(m.stream && { stream: m.stream }),
        ...(m.from && { from: m.from }),
        ...(m.role && { role: m.role }),
        ...(m.place && { place: m.place }),
        session: began.session,
        text: m.text,
        leading: began.leading,
        ...(began.direct && { direct: began.direct }),
      }
    : null;

/** Why a session can't be written to from here now, in a few words, or null: it is closed, or its client takes nothing from the app. */
export function unreachable(data: TeamPageData, session: string): null | { why: string; fix: "open-session" | null } {
  const s = sessionOf(data, session);
  const name = sessionName(data, session);
  if (s?.open === false) return { why: `${name} is closed. Agent Connector doesn't open it: open it in its own app.`, fix: null };
  if (s?.replies === false) return { why: `Agent Connector can't write to ${name} from here. Write in its own conversation.`, fix: "open-session" };
  return null;
}

export function sendAgain(
  data: TeamPageData,
  m: Pick<SentMessage, "session" | "stream" | "target" | "direct"> & Partial<Pick<SentMessage, "leading" | "state" | "text" | "at">>,
  fresh: Fresh = "current",
): Again {
  const to = recipient(data, fresh);
  const was = sessionName(data, m.session);
  if (to.held) return { session: null, why: to.held.why };
  // One written to a session as itself goes again to that session only, and only as the engine still lists it: the
  // same session, in this project, with the roles it had when the owner chose it.
  if (m.direct) {
    const now = data.recipients?.find((r) => r.session === m.session);
    if (!now) return { session: null, why: `${was} isn't open in this project now. Edit the message and choose a recipient.` };
    if (now.stamp !== m.direct.stamp)
      return { session: null, why: `${was}'s part in this project changed since you wrote this. Edit the message and check the recipient before sending.` };
    const closed = unreachable(data, m.session);
    if (closed) return { session: null, why: closed.why };
    const direct = { project: data.project, stamp: now.stamp };
    return {
      session: m.session,
      label: `Send again to ${was}`,
      leading: to.leading,
      direct,
      confirm: m.state === "unknown" ? `This may already have reached ${was}. If it did, sending it again gives it the same instruction twice.` : null,
    };
  }
  if ((m.target || data.target) && (!m.target || !data.target || m.stream !== data.target.scope || !sameLeader(m.target, data.target)))
    return { session: null, why: "The workstream, leader or run changed. Edit the message and check the recipient before sending." };
  if (to.session !== m.session)
    return { session: null, why: `It was written to ${was}, which doesn't lead now. Edit it to send it to ${to.session ? to.name : "whoever leads next"}.` };
  if (to.blocked) return { session: null, why: to.blocked.why };
  // To the leader of a project with one run it goes again as it was written: in the run that was open then, or outside
  // one, to the session as it was appointed then. The same session appointed again leads under another designation, and
  // a run that began or ended since is another run: neither is what the owner wrote to, so nothing is made anew for
  // it here. They take the text back and pick the recipient, as for a draft in that state. A record that doesn't say
  // what it was written to (an earlier version's) is never taken to match.
  if (!m.target) {
    if (!m.leading)
      return { session: null, why: `What ${was} led when you wrote this wasn't recorded. Edit the message and confirm the recipient before sending.` };
    if (!sameLeader(m.leading, to.leading))
      return {
        session: null,
        why:
          (m.leading.designation ?? null) !== (to.leading.designation ?? null)
            ? `${was} was appointed again since you wrote this. Edit the message and confirm the recipient before sending.`
            : "The run changed since you wrote this. Edit the message and confirm the recipient before sending.",
      };
  }
  // Now equal to what it was written with, which is what goes out.
  const { leading } = to;
  if (m.state !== "unknown") return { session: m.session, label: `Send again to ${was}`, confirm: null, leading };
  const { text, at } = m;
  const there =
    text !== undefined &&
    at !== undefined &&
    data.conversation.some(
      (e) =>
        e.kind === "to-leader" && e.session === m.session && e.workstream === m.stream && e.at >= at && e.at <= at + MATCH_WITHIN && sameText(text, e.text),
    );
  return {
    session: m.session,
    label: `Send again to ${was}`,
    leading,
    confirm: there
      ? `The same words are in ${was}'s conversation since you wrote this, so it very likely arrived. Sending it again gives it the same instruction twice.`
      : `This may already have reached ${was}. If it did, sending it again gives it the same instruction twice.`,
  };
}

// ---- the feed ----

type Update = Extract<TeamEntry, { kind: "update" }>;
export type FeedItem =
  /** The owner's own words: a run's goal, or a message sent from this page. `sent`: how its delivery stands. */
  | { kind: "owner"; stream?: string; id: string; at: number; text: string; goal: boolean; to: string | null; sent: SentMessage | null }
  /**
   * Something written to the leader that nothing says the owner wrote. `goal`: a run's goal that the project's
   * coordinator wrote under its authority, with its session where that is still known: an agent's words.
   */
  | { kind: "note"; stream?: string; id: string; at: number; text: string; to: string | null; own?: true; goal?: { by: string | null } }
  /** `own`, here and above: from the own conversation of a session the owner picked, whatever its part in the team. */
  | { kind: "said"; stream?: string; id: string; at: number; session: string; text: string; own?: true }
  /** A session's client told it how something in the background went. Nobody's words, and never the owner's. */
  | { kind: "background"; id: string; at: number; session: string; event: BackgroundEvent; text: string }
  /** One session's report, with the earlier ones it replaces folded under it. */
  | { kind: "update"; id: string; at: number; entry: Update; earlier: Update[]; needsOwner: boolean }
  /** Agent Connector's own line: the run began, the plan was approved, the leader changed. */
  | { kind: "line"; id: string; at: number; text: string; plan: boolean }
  /** Everything after it arrived since the owner last read to the end. */
  | { kind: "unread"; id: "unread"; at: number; count: number };

export interface FeedFilter {
  stream: Filter;
  session: string | null;
  /** One agent's sessions, all of them: each line stays under the session it is from. */
  agent?: string | null;
  /** With `agent`: the sessions of the group its row is in. Others of that agent, listed in another group, are left out. */
  among?: readonly string[] | null;
  /** Sessions whose lines are left out by `session`, and to whom what the owner sent from here is shown all the same. */
  also?: readonly string[];
  /** Words to find, in what was said and in who said it. */
  text: string;
}
/** The agent a session belongs to: as the page lists it, or, for one it doesn't list, the first part of its key. */
export const agentOfSession = (data: Pick<TeamPageData, "sessions">, session: string): string =>
  sessionOf(data, session)?.agent ?? session.slice(0, Math.max(0, session.indexOf(":")));

/** The activity strip follows the same selection as the feed, independently of text search. */
export const sentIn = (sent: readonly SentMessage[], stream: Filter, session: string | null) =>
  sent.filter((m) => (stream === null || m.stream === stream) && (session === null || m.session === session));

export const NO_FILTER: FeedFilter = { stream: null, session: null, text: "" };
export const filtered = (f: FeedFilter): boolean => f.stream !== null || f.session !== null || (f.agent ?? null) !== null || f.text.trim() !== "";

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

/**
 * The part a session had in what it sent, as it was then. Agent Connector's record of what it did says it: a verdict
 * is a reviewer's, and anything else is the leader's only where the run's own record says that the session led at
 * that time. Who leads now changes nothing about what was sent before.
 */
export function partIn(data: Pick<TeamPageData, "run">, entry: Pick<Update, "session" | "did" | "at">): string {
  if (entry.did === "approved" || entry.did === "changes-requested") return "Reviewer";
  const led = (data.run?.leaders ?? []).some((l) => l.session === entry.session && entry.at >= l.from && (l.until === null || entry.at < l.until));
  return led ? "Leader" : "Worker";
}

/** The part a session has now, in a word, for a line of its own conversation: it leads, coordinates, holds a role, or none of these. */
export function partNow(data: TeamPageData, session: string): string {
  if (data.leader?.session === session) return "Leader";
  if (data.coordinator?.session === session) return "Coordinator";
  return data.held?.find((h) => h.session === session)?.label ?? "";
}

/**
 * The feed: the page's one conversation, as it is drawn. What the owner sent from here is theirs; an update that
 * only replaces the one before it from the same session, about the same task, is folded under the newer one; a line
 * of Agent Connector's that repeats the one before it is dropped. A workstream shows only its own reports
 * and turns, including messages still in flight; a session's keeps what that session said and what was written
 * to it. `seen` puts a mark before what arrived since, unless the owner wrote it.
 */
export function feed(data: TeamPageData, filter: FeedFilter = NO_FILTER, sent: readonly SentMessage[] = [], seen = Number.POSITIVE_INFINITY): FeedItem[] {
  const { mine, pending } = matchSent(data.conversation, sent);
  const waiting = new Set([...needs(data, null).flatMap((n) => ("task" in n ? [n.task] : [])), ...(data.outside ?? []).map((t) => t.id)]);
  const card = data.card?.plan.id;
  const out: FeedItem[] = [];
  const only = filter.session;
  const agent = filter.agent ?? null;
  // The feed is narrowed to one session, or to one agent's sessions: lines that are nobody's in particular are left out.
  const narrowed = only !== null || agent !== null;
  const among = agent === null ? null : (filter.among ?? null);
  const within = (session: string | null | undefined) =>
    (only === null || session === only) &&
    (agent === null || (!!session && agentOfSession(data, session) === agent && (among === null || among.includes(session))));
  for (const e of data.conversation) {
    const stream = ("workstream" in e && e.workstream) || data.target?.scope;
    // A picked session's own lines are its own, whichever workstream is shown beside them.
    const own = "own" in e && e.own === true;
    if (!own && filter.stream !== null && stream !== filter.stream) continue;
    if (e.kind === "update") {
      if (!within(e.session)) continue;
      const last = out.at(-1);
      if (last?.kind === "update" && supersedes(e, last.entry)) {
        out[out.length - 1] = { ...last, id: e.id, at: e.at, entry: e, earlier: [...last.earlier, last.entry] };
        continue;
      }
      out.push({ kind: "update", id: e.id, at: e.at, entry: e, earlier: [], needsOwner: e.task !== null && waiting.has(e.task) });
    } else if (e.kind === "owner") {
      if (narrowed) continue;
      // A goal the coordinator wrote isn't the owner's message: it has no delivery, and nothing offers to send it again.
      if (e.delegated) out.push({ kind: "note", id: e.id, at: e.at, text: e.text, to: null, goal: { by: e.delegated.session } });
      else out.push({ kind: "owner", id: e.id, at: e.at, text: e.text, goal: true, to: null, sent: null });
    } else if (e.kind === "to-leader") {
      if (!within(e.session)) continue;
      const record = mine.get(e.id);
      // Shown as it was sent: the record's own text, which is what the owner wrote.
      if (record)
        out.push({
          kind: "owner",
          ...(e.workstream && { stream: e.workstream }),
          id: e.id,
          at: e.at,
          text: record.text,
          goal: false,
          to: e.session ?? null,
          sent: record,
        });
      else
        out.push({
          kind: "note",
          ...(e.workstream && { stream: e.workstream }),
          id: e.id,
          at: e.at,
          text: e.text,
          to: e.session ?? null,
          ...(own && { own }),
        });
    } else if (e.kind === "leader-said") {
      if (within(e.session))
        out.push({
          kind: "said",
          ...(e.workstream && { stream: e.workstream }),
          id: e.id,
          at: e.at,
          session: e.session,
          text: e.text,
          ...(own && { own }),
        });
    } else if (e.kind === "background") {
      if (within(e.session)) out.push({ kind: "background", id: e.id, at: e.at, session: e.session, event: e.event, text: e.text });
    } else if (!narrowed) {
      const text = e.kind === "leader-changed" ? leaderChanged(data, e.to) : e.kind === "missing" ? missingText(data, e) : runEvent(e.event);
      const last = out.at(-1);
      if (last?.kind === "line" && last.text === text) continue;
      out.push({ kind: "line", id: e.id, at: e.at, text, plan: e.kind === "run" && e.event === "plan-proposed" && e.id === `plan:${card}` });
    }
  }
  // What no line of a conversation stands for yet: still on its way, or never arrived.
  for (const m of pending) {
    if (filter.stream !== null && m.stream !== filter.stream) continue;
    if (!within(m.session) && !filter.also?.includes(m.session)) continue;
    // One that was delivered and isn't in the conversation that was read belongs to a part of it that isn't shown.
    if (m.state === "started" && data.conversation.length > 0 && m.at < data.conversation[0].at) continue;
    // The feed keeps the order it was put together in (oneConversation): the message goes before the first later line.
    const later = out.findIndex((i) => i.at > m.at);
    out.splice(later < 0 ? out.length : later, 0, {
      kind: "owner",
      ...(m.stream && { stream: m.stream }),
      id: `sent:${m.id}`,
      at: m.at,
      text: m.text,
      goal: false,
      to: m.session,
      sent: m,
    });
  }
  const words = filter.text.trim().toLowerCase();
  const found = words
    ? out.filter((i) => {
        const said =
          i.kind === "update"
            ? `${[i.entry, ...i.earlier].map((u) => `${updateText(u).summary} ${u.original ?? ""} ${u.report ? reportWords(u.report) : ""}`).join(" ")} ${sessionName(data, i.entry.session)} ${streamName(data, i.entry.workstream)}`
            : i.kind === "unread"
              ? ""
              : i.kind === "background"
                ? backgroundWords(i.event)
                : i.text;
        const who = i.kind === "said" || i.kind === "background" ? sessionName(data, i.session) : "";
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

/**
 * What every message from the room says of itself to the engine: it is for the session that leads this project, in
 * this run or outside one (null). The engine refuses it when that session isn't where the team's messages go at that
 * moment (src/team-runs.ts, `leadingRefusal`), so a page that is behind, in any way, is refused and never delivers to
 * a session that led before. In a project with one run it names the leader's designation too: a session that was
 * replaced and appointed again leads under another, and what was written to it before is not for it as it leads now.
 */
export type Leading = LedAs | TeamTarget;
/** The form for the leader of a project with one run: the project, the run that is open or none, and the leader's designation. */
export type LedAs = Pick<TeamTarget, "project" | "run"> & { designation?: string };

/**
 * What a message says of itself when its session is written to as itself and not as a leader: the project, and the
 * stamp the engine gave for that session when this page last read who can be written to. The engine delivers it only
 * while it reads the same session, in the same project, with the same roles (src/team-recipient.ts).
 */
export interface Direct {
  project: string;
  stamp: string;
}

function sameLeader(a: Leading, b: Leading) {
  if (a.project !== b.project || a.run !== b.run) return false;
  if (!("epoch" in a)) return !("epoch" in b) && (a.designation ?? null) === (b.designation ?? null);
  return "epoch" in b && a.scope === b.scope && a.epoch === b.epoch && a.designation === b.designation && a.session === b.session;
}

export interface Recipient {
  stream?: string;
  /** The session a message goes to, or null when nobody leads. */
  session: string | null;
  name: string;
  /** As what the session is written to: the leader of this project, in the run that is open or outside one. */
  leading: Leading;
  /** Set where the session is written to as itself: the engine holds the message to this, and `leading` says nothing. */
  direct?: Direct;
  /** What the owner looks at, in the page's words, kept with a message sent from it. */
  from?: string;
  /** The session's part and its place as the row over the field names them, kept with a message sent to it. */
  role?: string;
  place?: string;
  /** Null when a message can be written; else why not, and what the owner can do about it. */
  blocked: null | { why: string; fix: "choose-leader" | "open-session" | "choose-recipient" | null };
  /**
   * Null when a message can be sent now. Else what the page shows isn't current, so who leads isn't known for sure:
   * the field still takes text, and nothing is sent until the team has been read again. `retry`: reading it again is
   * the owner's to ask for, since the last read wasn't answered. `choose`: nothing is sent until the owner picks the
   * recipient again, since who the draft was for changed or can't be written to.
   */
  held: null | { why: string; retry: boolean; choose?: true };
}

/**
 * Who the composer writes to: the leader that stands now, of the open run or of the project. A message goes into
 * that session's own conversation, as one typed there would. It is never a run's goal and never an approval. The
 * page sends only by data that is current (`fresh`), and says with each message as what the session is written to
 * (`leading`), which the engine holds it to.
 */
export function recipient(data: TeamPageData, fresh: Fresh = "current"): Recipient {
  const why = heldWhy(fresh);
  const held = why === null ? null : { why, retry: fresh === "stale" };
  const leading: Leading = data.target ?? {
    project: data.project,
    run: data.run && runOpen(data) ? data.run.id : null,
    ...(data.leader && { designation: data.leader.designation }),
  };
  if (data.streams && !data.target)
    return { session: null, name: "the leader", leading, blocked: { why: "Select an available workstream to write to its leader.", fix: null }, held };
  if (!data.leader)
    return { session: null, name: "the leader", leading, blocked: { why: "Nobody leads yet. Choose a leader to write to.", fix: "choose-leader" }, held };
  const s = sessionOf(data, data.leader.session);
  const name = sessionName(data, data.leader.session);
  if (s?.open === false)
    return {
      session: data.leader.session,
      name,
      leading,
      blocked: { why: `${name} is closed. Agent Connector doesn't open it: open it in its own app, or choose another leader.`, fix: "choose-leader" },
      held,
    };
  if (s?.replies === false)
    return {
      session: data.leader.session,
      name,
      leading,
      blocked: { why: `Agent Connector can't write to ${name} from here. Write in its own conversation.`, fix: "open-session" },
      held,
    };
  return { session: data.leader.session, name, leading, blocked: null, held };
}

/** Why nothing can be sent just now, in the one line a short room has for it; what can be done about it is on the button beside it. */
export const briefly = (to: Recipient): string | null => {
  if (to.blocked?.fix === "open-session") return "Nothing can be sent to this leader from here.";
  if (to.blocked) return to.session === null ? "Nobody leads yet." : "The leader's session is closed. Open it in its own app.";
  return to.held?.retry ? "Nothing is sent until the team is read again." : (to.held?.why ?? null);
};

/** One message as it leaves the room: to whom, the words, and as what that session is written to. */
export interface Outgoing {
  stream?: string;
  session: string;
  text: string;
  leading: Leading;
  /** The session is written to as itself: this goes with the message in place of `leading`, and no thread code is added. */
  direct?: Direct;
  from?: string;
  /** For the record of it only: the recipient's part and place as the page named them. Nothing of it is sent. */
  role?: string;
  place?: string;
}

/**
 * What sending does now: the session and the text that go out, or null where nothing is sent. Nobody to write to, a
 * leader that can't be written to, data that isn't current, or nothing typed: Enter and the send button both ask
 * here, at the moment they are pressed.
 */
export const outgoing = (to: Recipient, draft: string): Outgoing | null =>
  to.session !== null && to.blocked === null && to.held === null && draft.trim() !== ""
    ? {
        ...(to.stream && { stream: to.stream }),
        ...(to.from && { from: to.from }),
        ...(to.role && { role: to.role }),
        ...(to.place && { place: to.place }),
        session: to.session,
        text: draft.trim(),
        leading: to.leading,
        ...(to.direct && { direct: to.direct }),
      }
    : null;

/**
 * What a press on Send, or Enter, sends: the message as the composer showed it when the press began (`began`), and
 * only while that is still so at the release (`now`): the same session, as leader of the same project in the same
 * run, by data that is current. It is never made anew from what stands at the release. A run that ended, began or was
 * replaced under the press sends nothing, like a leader that changed.
 */
export const outgoingAs = (began: Recipient, now: Recipient, draft: string): Outgoing | null =>
  now.held === null &&
  now.stream === began.stream &&
  now.session === began.session &&
  now.blocked === null &&
  now.direct?.stamp === began.direct?.stamp &&
  (began.direct !== undefined || sameLeader(now.leading, began.leading))
    ? outgoing(began, draft)
    : null;

/**
 * What a press on the composer's Send is a press on, as `pressOn` (team-view.ts) says it for every control that
 * writes: the project, the run that is open or none, who the message would go to and its words, and whether it would
 * go at all.
 */
export const sendOn = (to: Recipient, draft: string): string =>
  JSON.stringify([to.direct ?? to.leading, { send: to.session, stream: to.stream, text: draft.trim() }, [to.blocked === null, to.held === null]]);

/**
 * The engine's codes for a message it refused because its session isn't what the page said: it doesn't lead as said
 * (src/team-runs.ts), or it is no longer the session the owner chose, as they chose it (src/team-recipient.ts).
 */
export const NOT_LEADING: readonly string[] = ["not-leading", "run-changed", "team-off", "recipient-gone", "recipient-changed", "recipient-unknown"];

// ---- a new workstream ----

/** How the form that makes a workstream stands: whether it is being saved, why the last save failed, and the name that was sent. */
export interface Making {
  busy: boolean;
  why: string | null;
  name: string;
}
export const NOT_MAKING: Making = { busy: false, why: null, name: "" };

/**
 * Creates a workstream from what is typed, and tells how it stands at each step. What is typed isn't this function's:
 * whoever holds it keeps it until this answers true, so a save that fails loses nothing and says why.
 */
export async function makeStream(typed: string, create: (name: string) => Promise<void>, tell: (now: Making) => void): Promise<boolean> {
  const name = typed.trim();
  tell({ busy: true, why: null, name });
  try {
    await create(name);
    tell({ busy: false, why: null, name });
    return true;
  } catch (error) {
    tell({ busy: false, why: error instanceof Error && error.message ? error.message : "The workstream wasn't created.", name });
    return false;
  }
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
  /** Its whole name, as everywhere on the page. `label` and `mark` are its two parts (sessionParts in team-view.ts). */
  name: string;
  label: string;
  mark: string | null;
  /**
   * What a press on it is a press on (`pressOn`): the project, the run that is shown, the leader that stands, and what
   * choosing it sends. A press that began while it meant one of these and ends when it means another chooses nobody.
   */
  subject: string;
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
  // Named among everyone the menu can offer: two sessions that would read the same carry the start of their ids.
  const everyone = { sessions: [...data.sessions, ...data.others.filter((o) => !sessionOf(data, o.session))] };
  const option = (session: string, other: boolean): LeaderOption => {
    const s = sessionOf(data, session) ?? data.others.find((o) => o.session === session);
    const current = data.leader?.session === session;
    const change = leaderChange(data, session);
    const now = s && presence(s);
    const shown = !now || now === "unknown" ? "Not listed now" : presenceName(now);
    const action = change && change.label !== null ? change.action : null;
    const named = {
      session,
      name: sessionName(everyone, session),
      ...sessionParts(everyone, session),
      subject: pressOn(data, current ? null : action, [data.run?.id ?? null, data.leader?.designation ?? null]),
    };
    if (current) return { ...named, current, action, help: `Leads now · ${state.label}`, other };
    if (change && change.label === null) return { ...named, current, action: null, help: change.why, other };
    return { ...named, current, action, help: other ? `${shown} · checked when chosen` : shown, other };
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
