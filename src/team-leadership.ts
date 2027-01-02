// Leadership eligibility (docs/team-autonomy.md, "Who can lead"): whether one session could lead one team run now,
// what it lacks when it couldn't, and who could instead.
//
// One list of requirements for every agent. Nothing here knows an agent by name: what a session's client is given is
// the dispatcher's reading of its integration (`offered`), what it reported is its readiness
// (src/messaging/readiness.ts), what its agent's clients were last seen to do is the Capability Registry's record
// (src/registry/feed.ts), and who it is to the engine is the identity it was last observed at.
//
// That a client is given a tool is not that it has it: a client that listed no tools, or listed them before the list
// changed, calls none of the new ones. So the tools are met only on evidence of this very session: a tool list its
// own client reported that is the engine's list as it stands now and has every tool leading the run takes. Anything
// less is `unknown`, and the engine hands a run to nobody on it, a session the owner listed included. The registry's
// record is of an agent's clients and never of one session: it words an answer and makes nobody eligible.
//
// This reads and decides nothing. The write that gives a run checks again (WorkClaims.designate, TeamRuns.setLeader),
// and where the engine names a leader by itself it asks `recheck` inside that write (src/team-autonomy.ts). An answer
// of `unknown` is no verdict on a session: the owner may still name it by their own hand, and the engine never does.
import {
  LEADERSHIP_REQUIREMENTS,
  type LeadershipEligibility,
  type LeadershipRequirement,
  type LeadershipRequirementId,
  type LeadershipView,
  type RecordedToolStartup,
  type SessionReadiness,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import { meetsTrust, type TrustLevel } from "./messaging/principal.ts";
import type { ReadinessSubject } from "./messaging/readiness.ts";
import { hiddenScope } from "./team-runs.ts";
import type { WorkClaims } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";
import { actionTrust, grantedActions, roleTemplates } from "./working-roles.ts";

export { LEADERSHIP_REQUIREMENTS, type LeadershipEligibility, type LeadershipRequirement, type LeadershipView };

/** The run a session would lead: an open one, or one still to be started in that part of the project. */
export interface LeadTarget {
  project: string;
  /** The workstream the run is led for, or "" for the whole project. */
  scope: string;
  run: string | null;
}

export type Presence = "here" | "gone" | "unknown";

/**
 * The tools leading a run takes, each with the action it uses and when it is needed at all. A leader is told what to
 * do by `list_tasks`. It proposes the run's plan while none is approved, and offers tasks itself only where the
 * project lets a designated session do so. Whether a client is given a tool is asked of the dispatcher, never here.
 */
const LEADING_TOOLS: ReadonlyArray<{ tool: string; action: string | null; when: (needs: { plan: boolean; offers: boolean }) => boolean }> = [
  { tool: "list_tasks", action: null, when: () => true },
  { tool: "propose_plan", action: "propose", when: (needs) => needs.plan },
  { tool: "assign_task", action: "offer", when: (needs) => needs.offers },
];
/** The action that makes a designation one that can lead a run (src/team-runs.ts, LEADING_ACTION). */
const LEADING_ACTION = "propose";
const RANK: readonly TrustLevel[] = ["routing", "corroborated", "verified"];

export interface LeadershipDeps {
  claims: Pick<WorkClaims, "leaderPlaces" | "settings" | "projectIdentity" | "observedTrust">;
  /** Whether a session's access to Agent Connector stands, as every call of its is asked. */
  access: (session: string) => boolean;
  /** Its integration's own verdict on whether a session is there now (the one failover goes by). */
  presence: (session: string) => Promise<Presence>;
  /** The tool a call of an agent's sessions would be let through to, or nothing: the dispatcher's own reading. */
  offered: (agent: string, tool: string) => unknown;
  /** What each session's client reported of its tools lately. Without it nobody's tools are known, so nobody's are met. */
  readiness?: (sessions: ReadinessSubject[]) => Promise<Map<string, SessionReadiness>>;
  /**
   * The same of one session's tool list, as it stands at this very moment and read without waiting
   * (src/messaging/readiness.ts, `advertisedNow`). Asked inside the write that hands a run on: a list read before
   * something else was waited for may be stale by then, or from before the tools changed. Without it nothing is known.
   */
  advertised?: (session: string) => SessionReadiness["advertised"] | undefined;
  /** The Capability Registry's record of how far an agent's clients got in listing tools on this computer. */
  recorded?: (agent: string) => RecordedToolStartup;
  /**
   * SEAM for ADR 0011, decision 4 (independent arbitration), filled where the parts are put together: whether a
   * session arbitrates, or arbitrated, a dispute over one of this run's tasks. That decision's own record says
   * (its table of arbitrations: session, run, task, state). Asked inside the write that gives a run, so it reads the
   * ledger without waiting. Without it nobody is known to arbitrate, which is so wherever that decision isn't built.
   */
  arbitrates?: (run: string, session: string) => boolean;
}

const agentOf = (session: string) => session.slice(0, session.indexOf(":"));
const met = (id: LeadershipRequirementId): LeadershipRequirement => ({ id, state: "met", says: "" });
const missing = (id: LeadershipRequirementId, says: string): LeadershipRequirement => ({ id, state: "missing", says });
const unknown = (id: LeadershipRequirementId, says: string): LeadershipRequirement => ({ id, state: "unknown", says });

/**
 * Whether a requirement keeps the engine from naming a session by itself. What is missing always does. What can't be
 * told does for a session the engine chose (one that knows the work): it names nobody on a guess of its own. For a
 * session the owner listed as standby it doesn't, the owner having named it for exactly this, with one exception:
 * the tools. A run handed to a session whose client can't call what leading takes is a run nobody leads, so that
 * takes evidence whoever listed the session. The write that gives the run still makes every check of its own.
 */
export const bars = (requirement: LeadershipRequirement, listed: boolean) =>
  requirement.state === "missing" || (requirement.state === "unknown" && (!listed || requirement.id === "tools"));

/** What was read of a session before the requirements that wait: given by a caller that already asked. */
export interface Seen {
  presence?: Presence;
  places?: ReadonlyMap<string, { read: boolean }>;
  readiness?: SessionReadiness;
}

export class TeamLeadership {
  private readonly db: Db;
  private readonly deps: LeadershipDeps;

  constructor(db: Db, deps: LeadershipDeps) {
    this.db = db;
    this.deps = deps;
  }

  // ---- what the run asks ----

  private run(target: LeadTarget) {
    return target.run === null
      ? undefined
      : (this.db.prepare("SELECT id, project, leader, leader_scope, state, started_at FROM team_runs WHERE id = ?").get(target.run) as
          | { id: string; project: string; leader: string | null; leader_scope: string; state: string; started_at: number }
          | undefined);
  }

  /**
   * The actions a leader of this run holds: those the designation that leads it recorded, since a successor is
   * appointed from the same role. With nobody leading, those of the role a run's leader is appointed from: the one
   * role template that can lead a run, found by its actions and not by its name.
   */
  private actions(target: LeadTarget): string[] {
    const led = this.run(target)?.leader;
    const d = led ? (this.db.prepare("SELECT schema, actions FROM work_designations WHERE id = ?").get(led) as { schema: string; actions: string }) : undefined;
    return (d && grantedActions(d)) || (roleTemplates().find((r) => r.exclusive && r.actions.includes(LEADING_ACTION))?.actions ?? [LEADING_ACTION]);
  }

  /** The tools a leader of this run needs its client to be given, by what the run and the project are now. */
  private tools(target: LeadTarget): string[] {
    const actions = this.actions(target);
    const needs = {
      // A run without an approved plan waits for one from whoever leads it. One with a plan needs no other.
      plan: target.run === null || !this.db.prepare("SELECT 1 FROM team_plans WHERE run = ? AND state = 'approved'").get(target.run),
      offers: this.deps.claims.settings(target.project).offers === "designated",
    };
    return LEADING_TOOLS.filter((t) => (t.action === null || actions.includes(t.action)) && t.when(needs)).map((t) => t.tool);
  }

  /** The highest identity trust the leader's actions ask of a call. */
  private trust(target: LeadTarget): TrustLevel {
    const asked = this.actions(target).flatMap((a) => actionTrust(a) ?? []);
    return asked.reduce<TrustLevel>((most, t) => (RANK.indexOf(t) > RANK.indexOf(most) ? t : most), "routing");
  }

  // ---- each requirement that is read without waiting ----

  private access(session: string): LeadershipRequirement {
    return this.deps.access(session) ? met("access") : missing("access", "Its access to Agent Connector is revoked.");
  }

  /** The part of the project the run is for, apart from where the session is: asked of the ledger and the folder. */
  private part(target: LeadTarget): LeadershipRequirement | null {
    if (!target.scope) return null;
    const stream = this.db.prepare("SELECT state FROM workstreams WHERE id = ? AND project = ?").get(target.scope, target.project) as
      | { state: string }
      | undefined;
    if (!stream || stream.state !== "active") return missing("scope", "The run's workstream isn't active in this project.");
    if (hiddenScope(this.db, target.scope) !== null) return missing("scope", "The run's workstream is hidden from agents, so nobody could lead it.");
    if (this.deps.claims.projectIdentity(target.project) === null)
      return unknown("scope", "Agent Connector can't verify the project's folder now, so no role for a workstream can be given.");
    return null;
  }

  private given(target: LeadTarget, session: string): LeadershipRequirement {
    const lacks = this.tools(target).filter((tool) => !this.deps.offered(agentOf(session), tool));
    return lacks.length ? missing("tools", `Its client isn't given ${lacks.join(", ")}, which leading this run takes.`) : met("tools");
  }

  private identity(target: LeadTarget, session: string): LeadershipRequirement {
    const asked = this.trust(target);
    const seen = this.deps.claims.observedTrust(session);
    if (seen === null) return unknown("identity", "It hasn't called Agent Connector lately, so how well its calls are identified isn't known.");
    return meetsTrust(seen, asked)
      ? met("identity")
      : missing("identity", "Its calls are identified only by what they say of themselves. A leader's calls need an identity Agent Connector derives itself.");
  }

  /** No part in another run, and no handoff that isn't settled: the check a change of leader makes (assertParticipant). */
  private free(target: LeadTarget, session: string): LeadershipRequirement {
    const elsewhere =
      this.db.prepare("SELECT 1 FROM team_participants WHERE session = ? AND run IS NOT ?").get(session, target.run) ||
      this.db.prepare("SELECT 1 FROM team_unavailable WHERE session = ? AND origin IS NOT ?").get(session, target.run);
    return elsewhere ? missing("free", "It has work in another run, or a handoff that isn't settled.") : met("free");
  }

  /**
   * Whether a session judges this run's work, in words, or null: it is named to review one of its tasks, took a
   * review of one, arbitrates a dispute over one (`arbitrates`, the seam for ADR 0011's decision 4), is designated to
   * review in this part of the project, coordinates the project, or approved a plan of the workstream.
   */
  judges(target: LeadTarget, session: string): string | null {
    const { project, scope, run } = target;
    if (
      run !== null &&
      (this.db.prepare("SELECT 1 FROM team_run_tasks WHERE run = ? AND reviewer = ?").get(run, session) ||
        this.db.prepare("SELECT 1 FROM work_reviews v JOIN team_run_tasks t ON t.task = v.task WHERE t.run = ? AND v.session = ?").get(run, session))
    )
      return "It reviews this run's work.";
    if (run !== null && this.deps.arbitrates?.(run, session)) return "It arbitrates a dispute over this run's work.";
    const roles = this.db
      .prepare("SELECT schema, actions, scope FROM work_designations WHERE project = ? AND session = ? AND state = 'live'")
      .all(project, session) as Array<{ schema: string; actions: string; scope: string }>;
    const holds = (action: string, reach: (scope: string) => boolean) => roles.some((d) => reach(d.scope) && !!grantedActions(d)?.includes(action));
    if (holds("coordinate", () => true)) return "It coordinates this project, and a coordinator leads no run in it.";
    if (holds("review", (s) => s === "" || s === scope)) return "It is designated to review in this part of the project.";
    if (scope && this.db.prepare("SELECT 1 FROM team_coordination_approvals WHERE project = ? AND workstream = ? AND session = ?").get(project, scope, session))
      return "It approved a plan of this workstream, and takes no other part in it.";
    return null;
  }

  private apart(target: LeadTarget, session: string): LeadershipRequirement {
    const why = this.judges(target, session);
    return why === null ? met("apart") : missing("apart", why);
  }

  /**
   * Inside the write that gives a run, for a leader the engine names by itself: everything that can be read without
   * waiting, read again from the ledger as it is then. Answers the first requirement that isn't met, or null. Whether
   * the session is open, and where, is the designation's own reading in that same write (`openNow`).
   *
   * The tools are among them, and by more than what its client is given: what the client itself reported, as that
   * stands in this write. The reading before it (`equipped`) was followed by other lookups that wait, and a report
   * that went stale meanwhile, or a list from before the tools changed, is no evidence of what the client holds now.
   */
  recheck(target: LeadTarget, session: string, listed: boolean): LeadershipRequirement | null {
    const read = [this.access(session), this.part(target), this.equippedNow(target, session), this.identity(target, session), this.free(target, session)];
    return [...read, this.apart(target, session)].find((r) => r !== null && bars(r, listed)) ?? null;
  }

  /** The tools requirement without waiting: what its client is given, then what its client's report says at this moment. */
  private equippedNow(target: LeadTarget, session: string): LeadershipRequirement {
    const given = this.given(target, session);
    return given.state === "met" ? this.listedBy(target, session, this.deps.advertised?.(session)) : given;
  }

  // ---- the whole reading ----

  /**
   * Whether `session` could lead the target now: every requirement, each with what is missing or what couldn't be
   * told. The lookups that wait (is it open, where is its folder, what did its client report) are made here.
   */
  async eligibility(target: LeadTarget, session: string, seen: Seen = {}): Promise<LeadershipEligibility> {
    const places = seen.places ?? new Map((await this.deps.claims.leaderPlaces(target.project)).map((c) => [c.session, c]));
    const placed = places.get(session);
    // What the caller was just told, where it asked. Else listed in the project now is open now, and for one that
    // isn't its integration says whether it is there at all.
    const presence = seen.presence ?? (placed ? "here" : await this.deps.presence(session));
    const open =
      presence === "here"
        ? met("open")
        : presence === "gone"
          ? missing("open", "Its agent doesn't list it as an open session now.")
          : unknown("open", "Agent Connector couldn't check whether it is open now.");
    const access = this.access(session);
    const where = !placed
      ? presence === "here" && access.state === "met"
        ? missing("scope", "Its folder isn't in this project.")
        : unknown("scope", "Where its folder is can't be read while it isn't open and allowed.")
      : placed.read
        ? met("scope")
        : unknown("scope", "Agent Connector couldn't read which project its folder is in, so it can't be given a role that is part of Team.");
    const scope = where.state === "met" ? (this.part(target) ?? where) : where;
    const tools = await this.equipped(target, session, seen.readiness);
    const requirements = [open, access, scope, tools, this.identity(target, session), this.free(target, session), this.apart(target, session)];
    return { session, eligible: requirements.every((r) => r.state === "met"), requirements };
  }

  /**
   * The tools requirement on its own: what the session's client is given, then what its own client reported. The
   * engine asks it once more as the last thing before the write that hands a run on (src/team-autonomy.ts), since a
   * list reported a while ago is no evidence of the one the client holds now.
   */
  async equipped(target: LeadTarget, session: string, known?: SessionReadiness): Promise<LeadershipRequirement> {
    const given = this.given(target, session);
    return given.state === "met" ? this.reported(target, session, known) : given;
  }

  /**
   * What the session's own client reported of its tools. Met only by a list that is the engine's list as it stands
   * now (src/messaging/readiness.ts, `advertised`) and has every tool leading this run takes. A current list without
   * one of them, or a connected client that listed nothing, is something missing. Everything else can't be told: no
   * report tied to this session, a report gone stale, or a list from before the tools changed. The Capability
   * Registry's record of its agent's clients then only says which of the two it more likely is.
   */
  private async reported(target: LeadTarget, session: string, known?: SessionReadiness): Promise<LeadershipRequirement> {
    const agent = agentOf(session);
    let readiness = known;
    if (!readiness && this.deps.readiness) {
      try {
        readiness = (await this.deps.readiness([{ agent, sessionId: session.slice(agent.length + 1), workspace: null, listed: true }])).get(session);
      } catch {
        readiness = undefined;
      }
    }
    return this.listedBy(target, session, readiness?.advertised);
  }

  /** What a reading of its client's reported tool list comes to for this run. It waits for nothing. */
  private listedBy(target: LeadTarget, session: string, listed: SessionReadiness["advertised"] | undefined): LeadershipRequirement {
    const agent = agentOf(session);
    if (listed?.state === false) return missing("tools", "Its client is connected and hasn't listed Agent Connector's tools.");
    if (listed?.state === true) {
      const lacks = this.tools(target).filter((tool) => !listed.tools?.includes(tool));
      return lacks.length ? missing("tools", `The tool list its client reported has no ${lacks.join(", ")}.`) : met("tools");
    }
    let recorded: RecordedToolStartup | undefined;
    try {
      recorded = this.deps.recorded?.(agent);
    } catch {
      recorded = undefined; // the registry is information only: a failure there says nothing
    }
    // A summary for the agent on this computer, which says nothing certain of one session: it only words the answer.
    return recorded?.status === "resolved" && recorded.phase !== "listed"
      ? unknown("tools", "No client of its agent has listed Agent Connector's tools on this computer lately, so whether this one can use them isn't known.")
      : unknown(
          "tools",
          "Its client hasn't reported the tool list as it is now, so whether it has what leading this run takes isn't known. A client that is connected reports it by itself.",
        );
  }

  // ---- who knows the work ----

  /**
   * The sessions that know a run's work, by the run's own records, most familiar first. Never by which agent a
   * session is of, and never by where the page shows it:
   *
   *   1. it led this run before and the engine handed the run on when it was gone (newest first);
   *   2. it holds or held a claim on one of the run's tasks while the run went on (newest claim first);
   *   3. it is named as the worker of one of the run's tasks (in the plan's order);
   *   4. for a workstream's run: it has or had a role for that workstream (newest first).
   *
   * A session that led this run and stopped leading it in any other way than (1) is in no place at all, whichever
   * record would put it in one: the owner named another in its place, a coordinator did, or its role ended (removed,
   * its access revoked, its workstream suspended). The engine doesn't put back what was changed by anybody else, and
   * the records of (2) to (4) keep such a session, so the bar is on the whole order and not on one place. The session
   * that leads now isn't in it. Where two are equal the record's own id decides, which names no agent.
   */
  familiar(run: string): string[] {
    const r = this.run({ project: "", scope: "", run });
    if (!r) return [];
    const of = (sql: string, ...args: Array<string | number>) =>
      (this.db.prepare(sql).all(...args) as Array<{ session: string | null }>).flatMap((x) => x.session ?? []);
    // Each time somebody began to lead this run, oldest first, with the engine's own handoff that ended it, if one
    // did: a change of leader under the run's policy that took the run from that very designation.
    const stints = this.db
      .prepare(
        `SELECT d.session, d.id AS designation,
                (SELECT max(n.seq) FROM team_run_events n
                  WHERE n.run = e.run AND n.action = 'set-leader' AND n.seq > e.seq AND json_extract(n.detail, '$.from') = d.id
                    AND n.actor = 'engine' AND json_extract(n.detail, '$.coordination') IS NULL) AS handed
           FROM team_run_events e JOIN work_designations d ON d.id = coalesce(json_extract(e.detail, '$.to'), json_extract(e.detail, '$.leader'))
          WHERE e.run = ? AND e.action IN ('start', 'set-leader') ORDER BY e.seq`,
      )
      .all(run) as Array<{ session: string; designation: string; handed: number | null }>;
    // What counts of a session is the last time it led.
    const last = new Map(stints.map((s) => [s.session, s]));
    const before = [...last.values()].filter((s) => s.designation !== r.leader);
    const taken = new Set(before.filter((s) => s.handed === null).map((s) => s.session));
    const now = r.leader ? of("SELECT session FROM work_designations WHERE id = ?", r.leader)[0] : undefined;
    const order = [
      ...before
        .filter((s) => s.handed !== null)
        .sort((a, b) => Number(b.handed) - Number(a.handed))
        .map((s) => s.session),
      ...of(
        `SELECT c.session FROM work_claims c JOIN team_run_tasks t ON t.task = c.task
          WHERE t.run = ? AND c.project = ? AND c.acquired_at >= ? GROUP BY c.session ORDER BY max(c.acquired_at) DESC, max(c.id) DESC`,
        run,
        r.project,
        Number(r.started_at),
      ),
      ...of("SELECT agent AS session FROM team_run_tasks WHERE run = ? AND agent IS NOT NULL ORDER BY position", run),
      ...(r.leader_scope
        ? of(
            `SELECT p.session FROM team_coordination_parts p WHERE p.project = ? AND p.workstream = ?
              ORDER BY p.at DESC, (SELECT max(d.id) FROM work_designations d WHERE d.project = p.project AND d.scope = p.workstream AND d.session = p.session) DESC`,
            r.project,
            r.leader_scope,
          )
        : []),
    ];
    return [...new Set(order)].filter((s) => s !== now && !taken.has(s));
  }

  /** What a run that goes on asks to be led: its own project and part of it. Null for one that ended or isn't there. */
  targetOf(run: string): LeadTarget | null {
    const r = this.run({ project: "", scope: "", run });
    return r && r.state !== "ended" ? { project: r.project, scope: r.leader_scope, run: r.id } : null;
  }

  /**
   * The owner's reading: one session's eligibility where one is asked about, and the project's sessions that meet
   * every requirement now. Those that know the run's work come first, in `familiar`'s order. The rest follow as the
   * picker lists them, which is no order of preference: the engine never chooses among those.
   */
  async view(target: LeadTarget, session: string | null, limit = 8): Promise<LeadershipView> {
    const r = this.run(target);
    if (target.run !== null && (!r || r.project !== target.project || r.leader_scope !== target.scope || r.state === "ended"))
      throw new ClaimError("unknown", "There's no such run in that part of the project.");
    const listed = await this.deps.claims.leaderPlaces(target.project);
    const places = new Map(listed.map((c) => [c.session, c]));
    const known = target.run === null ? [] : this.familiar(target.run);
    const now = r?.leader
      ? (this.db.prepare("SELECT session FROM work_designations WHERE id = ?").get(r.leader) as { session: string } | undefined)
      : undefined;
    const order = [...known.filter((s) => places.has(s)), ...listed.map((c) => c.session).filter((s) => !known.includes(s))];
    const alternatives: LeadershipView["alternatives"] = [];
    for (const candidate of order) {
      if (alternatives.length >= limit) break;
      if (candidate === session || candidate === now?.session) continue;
      if ((await this.eligibility(target, candidate, { places })).eligible)
        alternatives.push({ session: candidate, title: places.get(candidate)?.title ?? null, familiar: known.includes(candidate) });
    }
    return {
      project: target.project,
      scope: target.scope || null,
      run: target.run,
      asked: session === null ? null : await this.eligibility(target, session, { places }),
      alternatives,
    };
  }
}
