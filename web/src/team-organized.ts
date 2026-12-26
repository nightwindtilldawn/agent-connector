// Session organization in the Team room (docs/adr/0008-session-organization.md): where the engine says each session of
// the project is, for the left column. It works out no place of its own. Plain data, no React, tested from Node.
import type { Organization, OrganizedSession } from "../../src/api-types.ts";
import { waitingGroups } from "./session-places.ts";
import type { OutsideTask } from "./team-contract.ts";
import { type Presence, presenceName, type RosterInput, type RosterSession, type RosterWorkstream } from "./team-roster.ts";

/** Whether organization has a say in this project: it is on, or something it placed still stands. */
export const organizes = (org: Organization | null | undefined): org is Organization => !!org && (org.policy !== "off" || org.standing > 0);

/** A session with no part in any run or role: its place and its purpose are all there is to say of it. */
export const INDEPENDENT = "Independent";
const PRESENCE: Partial<Record<OrganizedSession["state"], Presence>> = { closed: "closed", running: "running" };
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * The left column from the engine's answer, with what the page's own data says of the run on top. Every session that
 * is in a workstream is listed, also one that no run, role or task names; of the rest, those with a part in the
 * project and those that aren't closed. A closed session in no workstream is left to the Workbench. The engine places
 * nothing in an archived workstream and lists none: one that the run still has tasks in stays as the page has it.
 */
export function organizedInput(
  base: RosterInput,
  org: Organization,
  called: (session: string) => Pick<RosterSession, "name" | "label" | "mark">,
  outside: readonly OutsideTask[] = [],
): RosterInput {
  const run = new Map(base.workstreams.map((w) => [w.id, w]));
  const parts = new Map(base.sessions.map((s) => [s.session, s]));
  const asked = (id: string) => outside.filter((t) => t.workstream === id).length;
  const inside = (id: string) => org.sessions.filter((s) => s.place.workstream === id).length;
  const active = org.workstreams.map((w): RosterWorkstream => {
    const own = run.get(w.id);
    // All its tasks, a run's and the others, as the Workbench counts them. How far the run is, the overview says.
    const { total, done, blocked, review } = w.tasks;
    const note = [
      total ? `${done} of ${total} done` : null,
      blocked ? `${blocked} blocked` : null,
      review ? `${review} in review` : null,
      count(inside(w.id), "session"),
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      id: w.id,
      name: w.name,
      purpose: w.purpose,
      hiddenFromAgents: w.hiddenFromAgents,
      tasks: w.tasks,
      note,
      needs: (own?.needs ?? 0) + Number(org.waiting.some((p) => p.workstream === w.id)) + asked(w.id),
    };
  });
  const archived = base.workstreams.filter((w) => !active.some((a) => a.id === w.id)).map((w) => ({ ...w, needs: w.needs + asked(w.id) }));
  const workstreams = [...active, ...archived];
  const listed = new Set(org.sessions.map((s) => s.session));
  // Where else it takes part: what the engine has of it, and what the page's run names it for, taken up or not.
  const alsoIn = (primary: string | null, engines: RosterSession["also"], own?: RosterSession): RosterSession["also"] => {
    const also = new Map(engines.map((a) => [a.workstream, a.as]));
    for (const a of own?.also ?? []) if (!also.has(a.workstream)) also.set(a.workstream, a.as);
    if (own?.place.workstream && !also.has(own.place.workstream)) also.set(own.place.workstream, own.tasks.some((t) => t.as === "review") ? "review" : "work");
    return [...also].flatMap(([workstream, as]) => (workstream !== primary && workstreams.some((w) => w.id === workstream) ? [{ workstream, as }] : []));
  };
  const sessions = org.sessions.flatMap((s): RosterSession[] => {
    const own = parts.get(s.session);
    if (!own && !s.place.workstream && s.state === "closed") return [];
    const state = own?.state ?? PRESENCE[s.state] ?? "open";
    const works = (...columns: string[]) => s.tasks.find((t) => t.as === "work" && columns.includes(t.column))?.title;
    const [doing, blocked, next] = [works("in_progress"), works("blocked"), works("ready", "waiting")];
    const reviewing = s.tasks.find((t) => t.as === "review")?.title;
    const offered = s.tasks.find((t) => t.as === "offer")?.title;
    // What it does, in the engine's or its own words: a blocker, a task, a review, what it is to do, or what it is for.
    // The engine knows who holds and who reviews each task now, so the page's own guess from the run isn't asked.
    const does = s.blocker
      ? `Blocked: ${s.blocker}`
      : doing
        ? `Working on “${doing}”`
        : blocked
          ? `Blocked on “${blocked}”`
          : reviewing
            ? `Reviewing “${reviewing}”`
            : next
              ? `Has “${next}” to do`
              : offered
                ? `Offered “${offered}”`
                : s.purpose;
    return [
      {
        session: s.session,
        agent: s.agent,
        ...(own ? { name: own.name, label: own.label, mark: own.mark } : called(s.session)),
        state,
        leader: own?.leader ?? false,
        role: own && own.role !== "In this project" ? own.role : (s.roles[0]?.label ?? (s.tasks.length ? "In this project" : INDEPENDENT)),
        activity: does ?? (own ? presenceName(own.state) : ""),
        place: { workstream: s.place.workstream },
        whole: own?.whole ?? s.roles.some((r) => r.workstream === null),
        also: alsoIn(s.place.workstream, s.also, own),
        tasks: own?.tasks.length ? own.tasks : s.tasks.flatMap(({ as, ...t }) => (as === "offer" ? [] : [{ ...t, as }])),
      },
    ];
  });
  // One that has a part and that the engine doesn't show in this project: the owner put it elsewhere, or nothing lists it.
  // Its part is named, and neither a place nor what it does now is made up for it.
  const rest = base.sessions
    .filter((s) => !listed.has(s.session))
    .map((s) => ({ ...s, place: { workstream: null }, activity: presenceName(s.state), also: alsoIn(null, [], s) }));
  // All together: what the rows below it have, and the run's tasks in no workstream.
  const sum = (count: (tasks: RosterWorkstream["tasks"]) => number) =>
    workstreams.reduce((n, w) => n + count(w.tasks) - (run.get(w.id) ? count((run.get(w.id) as RosterWorkstream).tasks) : 0), 0);
  const [total, done] = [base.all.total + sum((t) => t.total), base.all.done + sum((t) => t.done)];
  return {
    workstreams,
    all: {
      note: total ? `${done} of ${total} done` : base.all.note,
      total,
      done,
      needs: base.all.needs + waitingGroups(org).length + outside.length,
    },
    sessions: [...sessions, ...rest],
  };
}
