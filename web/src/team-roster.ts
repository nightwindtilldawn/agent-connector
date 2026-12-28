// The Team room's left column as data, and nothing else: one adapter with a plain input (docs/team.md, "The Team
// room"). Whoever knows where a project's sessions are fills a `RosterInput`, and `rosterOf` makes of it what the
// column draws (web/src/TeamRail.tsx): the workstreams, and each session once, under its primary workstream.
//
// Two things fill it. Today `rosterInput` in web/src/team-room.ts does, from what the Team page already has. The
// session-organization work fills the same input from its own answer: a workstream also without a run's task, a
// session's `place.workstream` taken as it comes and never worked out again here, and the other workstreams a session
// has a part in on its one row. This module imports nothing, reads nothing and decides no place.

/** How a session stands with its agent's client: in a turn, open, closed, or not listed by it now. */
/** `silent`: its agent says that it is in a turn, and nothing was heard of it for a while. It may work or not. */
export type Presence = "running" | "silent" | "open" | "closed" | "unknown";

export interface RosterWorkstream {
  id: string;
  name: string;
  purpose: string;
  hiddenFromAgents: boolean;
  tasks: { total: number; done: number; blocked: number; review: number };
  /** One line under its name: "3 of 5 done", with what stands out after it. */
  note: string;
  /** How many things in it wait for the owner. */
  needs: number;
}

export interface RosterSession {
  /** The session's key, "<agent>:<session id>". */
  session: string;
  agent: string;
  /** As it is named everywhere on the page: "Claude Code · Lead the login work". */
  name: string;
  /**
   * The same name in two parts, where two sessions are called the same: what it is called, and what tells it from the
   * other (the start of its id). The column cuts a long label and keeps the mark in view. Left out, `name` is drawn whole.
   */
  label?: string;
  mark?: string | null;
  state: Presence;
  /** It leads now. One session at most. */
  leader: boolean;
  /** Its part, in a few words: "Leader", "Reviewer", a role's own label. */
  role: string;
  /** What it does now: the task it works on or reviews, or whether it can be reached. */
  activity: string;
  /** Its primary workstream, or null. Taken as given. */
  place: { workstream: string | null };
  /** It has a part in the whole project (it leads all of it, or holds a role for all of it), so no one workstream is its place. */
  whole: boolean;
  /** Other workstreams it has a part in. They are named on its row: it never gets a second one. */
  also: Array<{ workstream: string; as: "work" | "review" | "lead" | "part" }>;
  tasks: Array<{ id: string; title: string; workstream: string | null; as: "work" | "review"; column: string }>;
}

/** What the left column is filled from. */
export interface RosterInput {
  /** Every workstream to list, in the order to list them. */
  workstreams: RosterWorkstream[];
  /** The row for all workstreams together. */
  all: { note: string; needs: number; done: number; total: number };
  /** Every session with a part in the project, each once, in any order. */
  sessions: RosterSession[];
}

/** One agent's sessions in a group, in the group's order: what the column draws under the agent's name. */
export interface RosterProvider {
  agent: string;
  sessions: RosterSession[];
}

export interface RosterGroup {
  /** A workstream's id; "project" for sessions with a part in all of it; "none" for those not organized yet. */
  id: string;
  name: string;
  sessions: RosterSession[];
  /** The same sessions by the agent they belong to, each agent once, in the order its first session comes. */
  providers: RosterProvider[];
}

/** A group's sessions by agent. Nothing is worked out: a session's agent is the one it came with. */
export function byProvider(sessions: readonly RosterSession[]): RosterProvider[] {
  const out: RosterProvider[] = [];
  for (const s of sessions) {
    const there = out.find((p) => p.agent === s.agent);
    if (there) there.sessions.push(s);
    else out.push({ agent: s.agent, sessions: [s] });
  }
  return out;
}

/** What the column draws: the input, its sessions in their order, and the same sessions in groups. */
export interface Roster extends RosterInput {
  groups: RosterGroup[];
}

export const WHOLE_PROJECT = "Whole project";
export const NOT_ORGANIZED = "Not organized yet";
const PRESENCE: Record<Presence, string> = { running: "Working", silent: "May be working", open: "Available", closed: "Closed", unknown: "Not listed" };
export const presenceName = (state: Presence): string => PRESENCE[state];

/**
 * Each session once: under its primary workstream where that is one of the listed ones, else under the whole project
 * where it has a part in all of it, else as not organized yet. Groups are in the workstreams' order, between those
 * two, and one with nobody in it is left out.
 */
export function groupRoster(workstreams: ReadonlyArray<Pick<RosterWorkstream, "id" | "name">>, sessions: readonly RosterSession[]): RosterGroup[] {
  const known = new Set(workstreams.map((w) => w.id));
  const of = (s: RosterSession) => (s.place.workstream !== null && known.has(s.place.workstream) ? s.place.workstream : s.whole ? "project" : "none");
  const groups: RosterGroup[] = [
    { id: "project", name: WHOLE_PROJECT, sessions: [], providers: [] },
    ...workstreams.map((w) => ({ id: w.id, name: w.name, sessions: [] as RosterSession[], providers: [] as RosterProvider[] })),
    { id: "none", name: NOT_ORGANIZED, sessions: [], providers: [] },
  ];
  for (const s of sessions) groups.find((g) => g.id === of(s))?.sessions.push(s);
  return groups.filter((g) => g.sessions.length > 0).map((g) => ({ ...g, providers: byProvider(g.sessions) }));
}

/** The column's data from its input. The leader first, then whoever works now, then by name: the same order whenever nothing changed. */
export function rosterOf(input: RosterInput): Roster {
  const rank = (s: RosterSession) => (s.leader ? 0 : s.state === "running" ? 1 : s.state === "open" ? 2 : 3);
  const sessions = [...input.sessions].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.session.localeCompare(b.session));
  return { ...input, sessions, groups: groupRoster(input.workstreams, sessions) };
}
