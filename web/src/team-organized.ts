// Session organization in the Team room (docs/adr/0008-session-organization.md): where the engine says each session of
// the project is, for the left column, and what independent sessions sent, for the conversation. It works out no place
// of its own. Plain data, no React, tested from Node.
import type { Organization, OrganizedSession, ProjectUpdates, TeamUpdate, TeamUpdates } from "../../src/api-types.ts";
import { waitingGroups } from "./session-places.ts";
import { type Presence, presenceName, type RosterInput, type RosterSession, type RosterWorkstream } from "./team-roster.ts";

/** Whether organization has a say in this project: it is on, or something it placed still stands. */
export const organizes = (org: Organization | null | undefined): org is Organization =>
  !!org && (org.policy !== "off" || org.sessions.some((s) => s.place.id !== null));

/** A session with no part in any run or role: its place and its purpose are all there is to say of it. */
export const INDEPENDENT = "Independent";
const PRESENCE: Partial<Record<OrganizedSession["state"], Presence>> = { closed: "closed", running: "running" };
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * The left column from the engine's answer, with what the page's own data says of the run on top. Every session that
 * is in a workstream is listed, also one that no run, role or task names; of the rest, those with a part in the
 * project and those that aren't closed. A closed session in no workstream is left to the Workbench.
 */
export function organizedInput(base: RosterInput, org: Organization, nameOf: (session: string) => string): RosterInput {
  const run = new Map(base.workstreams.map((w) => [w.id, w]));
  const parts = new Map(base.sessions.map((s) => [s.session, s]));
  const inside = (id: string) => org.sessions.filter((s) => s.place.workstream === id).length;
  const workstreams = org.workstreams.map((w): RosterWorkstream => {
    const own = run.get(w.id);
    // A run's own count stays: the note then says how far the run is there. Otherwise the board's, or who is in it.
    const { total, done, blocked } = w.tasks;
    const note = own?.tasks.total
      ? own.note
      : [total ? `${done} of ${total} done` : null, blocked ? `${blocked} blocked` : null, count(inside(w.id), "session")].filter(Boolean).join(" · ");
    return {
      id: w.id,
      name: w.name,
      purpose: w.purpose,
      hiddenFromAgents: w.hiddenFromAgents,
      tasks: own?.tasks.total ? own.tasks : w.tasks,
      note,
      needs: (own?.needs ?? 0) + Number(org.waiting.some((p) => p.workstream === w.id)),
    };
  });
  const listed = new Set(org.sessions.map((s) => s.session));
  const sessions = org.sessions.flatMap((s): RosterSession[] => {
    const own = parts.get(s.session);
    if (!own && !s.place.workstream && s.state === "closed") return [];
    const state = own?.state ?? PRESENCE[s.state] ?? "open";
    const doing = s.tasks.find((t) => t.as === "work");
    const reviewing = s.tasks.find((t) => t.as === "review");
    // What it does, in the engine's or its own words: a blocker, a task, a review, or what it is for.
    const does = s.blocker
      ? `Blocked: ${s.blocker}`
      : doing
        ? `Working on “${doing.title}”`
        : reviewing
          ? `Reviewing “${reviewing.title}”`
          : (s.purpose ?? undefined);
    return [
      {
        session: s.session,
        agent: s.agent,
        name: own?.name ?? nameOf(s.session),
        state,
        leader: own?.leader ?? false,
        role: own && own.role !== "In this project" ? own.role : (s.roles[0]?.label ?? (s.tasks.length ? "In this project" : INDEPENDENT)),
        // The run's word where it has one. "Available" says less than what the session itself reported.
        activity: own && own.activity !== presenceName(own.state) ? own.activity : (does ?? own?.activity ?? ""),
        place: { workstream: s.place.workstream },
        whole: own?.whole ?? s.roles.some((r) => r.workstream === null),
        also: s.also.filter((a) => a.workstream !== s.place.workstream && workstreams.some((w) => w.id === a.workstream)),
        tasks: own?.tasks.length ? own.tasks : s.tasks,
      },
    ];
  });
  // One the engine's list doesn't have, and that has a part: as the page knows it.
  return {
    workstreams,
    all: { ...base.all, needs: base.all.needs + waitingGroups(org).length },
    sessions: [...sessions, ...base.sessions.filter((s) => !listed.has(s.session))],
  };
}

/**
 * The updates the conversation shows, in the ledger's order: the run's, and those of tasks that no run has. Another
 * run's stay with that run. Both lists hold the newest, so what the project's doesn't have is older than all of it.
 */
export function conversationUpdates(
  run: { id: string; startedAt: number } | null,
  sent: TeamUpdates | null,
  project: ProjectUpdates | null | undefined,
  inRuns: ReadonlySet<string>,
): { before: TeamUpdate[]; during: TeamUpdate[] } {
  const own = run && sent?.run === run.id ? sent.updates : [];
  if (!project) return { before: [], during: own };
  const [mine, there] = [new Set(own.map((u) => u.id)), new Set(project.updates.map((u) => u.id))];
  const all = [...own.filter((u) => !there.has(u.id)), ...project.updates.filter((u) => mine.has(u.id) || !inRuns.has(u.task))];
  const early = (u: TeamUpdate) => !mine.has(u.id) && (!run || u.at < run.startedAt);
  return { before: all.filter(early), during: all.filter((u) => !early(u)) };
}
