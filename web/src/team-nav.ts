// The Team page's navigation as a tree, and nothing of the browser in it: project, workstream, agent, session
// (docs/team.md, "The Team page"). It reads the left column's `Roster` and decides only what is listed, under what,
// and what a search leaves in. A project can have hundreds of sessions: a branch begins folded once there are many,
// a long branch begins short, and a search opens every branch it finds something in.
import type { Roster, RosterProvider, RosterSession, RosterWorkstream } from "./team-roster.ts";

/** One workstream of the tree, or one of the two parts that are no workstream: the whole project, and nowhere yet. */
export interface NavBranch {
  /** A workstream's id, "project" or "none": the roster's own group ids. */
  id: string;
  name: string;
  /** Null for the two parts that are no workstream. */
  workstream: RosterWorkstream | null;
  /** Its sessions by agent, in the roster's order. With a search, those the search leaves in. */
  providers: RosterProvider[];
  /** How many sessions it has, whatever the search leaves in. */
  count: number;
  /** How many of them are listed. */
  listed: number;
}

export interface NavTree {
  workstreams: NavBranch[];
  /** Sessions with a part in the whole project, then those in no workstream. Left out where there are none. */
  others: NavBranch[];
  /** A search is on. */
  searching: boolean;
  /** Sessions and workstreams the search found. Meaningless without one. */
  found: number;
}

/** From this many sessions on, workstreams begin folded: the column is a list of workstreams first. */
export const NAV_FOLD_FROM = 25;
/** Apply the limit independently so one busy agent can't crowd another out of the workstream. */
const PROVIDER_SHOWN = 5;
export function listedSessions(sessions: readonly RosterSession[], selected: string | null, waiting: ReadonlySet<string>) {
  return sessions.filter((s, i) => i < PROVIDER_SHOWN || s.session === selected || waiting.has(s.session));
}

const words = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/** What a session is found by: its name, its agent, its part, and its id as its agent gave it. */
const sessionText = (s: RosterSession, agentName: (agent: string) => string): string =>
  `${s.name} ${agentName(s.agent)} ${s.role} ${s.session.slice(s.session.indexOf(":") + 1)}`.toLowerCase();

const byAgent = (sessions: readonly RosterSession[]): RosterProvider[] => {
  const out: RosterProvider[] = [];
  for (const s of sessions) {
    const there = out.find((p) => p.agent === s.agent);
    if (there) there.sessions.push(s);
    else out.push({ agent: s.agent, sessions: [s] });
  }
  return out;
};

/**
 * The tree, as a search leaves it. Every word of the search must be found: in a workstream's name, which keeps all of
 * its sessions, or in a session's own name, agent, part or id. A workstream without sessions is listed while nothing
 * is searched for, and when its own name is found.
 */
export function navTree(roster: Roster, agentName: (agent: string) => string, query = ""): NavTree {
  const asked = words(query);
  const searching = asked.length > 0;
  let found = 0;
  const branch = (id: string, name: string, workstream: RosterWorkstream | null): NavBranch | null => {
    const sessions = roster.groups.find((g) => g.id === id)?.sessions ?? [];
    if (!searching) return { id, name, workstream, providers: byAgent(sessions), count: sessions.length, listed: sessions.length };
    const named = name.toLowerCase();
    const whole = workstream !== null && asked.every((w) => named.includes(w));
    const kept = whole ? sessions : sessions.filter((s) => asked.every((w) => `${named} ${sessionText(s, agentName)}`.includes(w)));
    if (!whole && kept.length === 0) return null;
    found += kept.length + (whole ? 1 : 0);
    return { id, name, workstream, providers: byAgent(kept), count: sessions.length, listed: kept.length };
  };
  const workstreams = roster.workstreams.flatMap((w) => branch(w.id, w.name, w) ?? []);
  const others = roster.groups
    .filter((g) => !roster.workstreams.some((w) => w.id === g.id))
    .flatMap((g) => {
      const b = branch(g.id, g.name, null);
      return b && b.listed > 0 ? [b] : [];
    });
  return { workstreams, others, searching, found };
}

/**
 * Whether a workstream's sessions are listed under it now. A search opens what it found in. Else the owner's own
 * press decides for the visit (`pressed`), and before any press: the branch that holds what is selected is open, and
 * every branch is while the project has few sessions.
 */
export function branchOpen(
  branch: Pick<NavBranch, "id">,
  at: { searching: boolean; pressed: ReadonlyMap<string, boolean>; selected: string | null; sessions: number },
): boolean {
  if (at.searching) return true;
  const pressed = at.pressed.get(branch.id);
  if (pressed !== undefined) return pressed;
  return at.selected === branch.id || at.sessions < NAV_FOLD_FROM;
}
