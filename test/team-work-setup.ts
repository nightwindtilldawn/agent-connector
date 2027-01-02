// What test/team-work.test.ts and its 2 further parts (test/team-work-2.test.ts to -3.test.ts) share. They were one
// file, split by running time so that CI runs the parts side by side; no test was changed.
// Team, milestone 5 (docs/adr/0007-team-coordination-loop.md, "Assignment and completion"; docs/team.md): a run's
// tasks reserved for the sessions its plan names, the one offer the engine makes for each, claims that accept it with
// no card, proposals reserved for their named reviewer, completion by the project's rule, and what goes to the owner.
// These tests hold that a chain of dependent tasks moves on with no act of the owner's, that every restriction holds
// at every revision while what the engine does by itself needs the approved one, that a completion names the rule and
// never the owner, and that nothing outside a run is decided differently than before.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { type NeedsOwnerReason, PLAN_SCHEMA, type PlanProposal, type PlanTask, type TeamFinding, type TeamTaskView } from "../src/api-types.ts";
import { type Db, openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { planTaskId, TeamPlans } from "../src/team-plans.ts";
import { TeamRuns } from "../src/team-runs.ts";
import type { TeamCauses, TurnLogs } from "../src/team-work.ts";
import { type SessionNow, WorkClaims } from "../src/working-claims.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { WorkingState } from "../src/working-state.ts";
import { Workstreams } from "../src/workstreams.ts";

export const root = mkdtempSync(join(tmpdir(), "ac-team-work-"));
after(() => rmSync(root, { recursive: true, force: true }));
export const folder = (name: string) => {
  const p = join(root, name);
  mkdirSync(p, { recursive: true });
  return p;
};
export const P1 = folder("project-one");
export const P2 = folder("project-two");
export const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
export const REVIEWS = roleTemplates().find((r) => r.actions.includes("review"))!.id;
export const HOUR = 60 * 60_000;

export const who = (key: string, workspace = P1, trust: TrustLevel = "corroborated"): AgentSessionPrincipal => ({
  kind: "agent-session",
  agent: key.split(":")[0],
  sessionId: key.split(":")[1],
  workspace,
  evidence: [{ kind: "runtime-corroborated", source: "test" }],
  trust,
});
export const LEAD = "alpha:lead";
export const W1 = "alpha:w1";
export const W2 = "beta:w2";
export const REV = "gamma:rev";
export const REV2 = "gamma:rev2";
export const OUT = "beta:out";

export const task = (key: string, more: Partial<PlanTask> = {}): PlanTask => ({
  key,
  title: `Task ${key}`,
  objective: `Do ${key}.`,
  acceptance: [`${key} works`],
  dependencies: [],
  agent: W1,
  reviewer: REV,
  ...more,
});
/** Three dependent tasks, all for one worker and one reviewer. */
const chain = () => [task("parse"), task("store", { dependencies: ["parse"] }), task("report", { dependencies: ["store"] })];

let setups = 0;

/**
 * One project with a leader, two workers, two reviewers and a session no plan names; and a second project. The turn
 * records are written by the tests, and `logs` stands in for the engine's log reads: every look says each log is
 * read to its end now, but for the sessions in `unread`. `told`: the causes also say what a session was told, so each
 * pass raises what is owed by then (src/team-owed.ts).
 */
export function setup(opts: { db?: Db; team?: boolean; told?: boolean } = {}) {
  const db = opts.db ?? openDb(":memory:");
  const projects = new Projects(db);
  projects.register(P1);
  projects.register(P2);
  /** Folders whose project can't be read now: Team's reading says so, and the older one names none. */
  const unplaced = new Set<string>();
  const projectOf = (workspace: string | null) => (workspace && !unplaced.has(workspace) ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
  const projectNow = (workspace: string | null) => (workspace && unplaced.has(workspace) ? undefined : projectOf(workspace));
  const P = projectOf(P1)!;
  const access = new AgentAccess(db);
  const listing = new Map<string, SessionNow>();
  let asked = 0;
  const sessionNow = async (p: AgentSessionPrincipal): Promise<SessionNow> => {
    asked++;
    const key = `${p.agent}:${p.sessionId}`;
    return listing.has(key) ? (listing.get(key) as SessionNow) : { workspace: P1 };
  };
  const ws = new WorkingState(db);
  let now = 1_800_000_000_000;
  const clock = () => ++now;
  const raised: Array<{ reason: string; subject: string; task: string | null; to: string | null; run: string; attempt?: string }> = [];
  const causes: TeamCauses = {
    arise(cause, recipient, run, opts = {}) {
      assert.ok(db.isTransaction, "a cause is raised inside the transaction that made it");
      // As the wake-ups answer (TeamWakes.arise): one event is one cause, and only what its recipient did renews it.
      const known = raised.some((r) => r.reason === cause.reason && r.subject === cause.subject && r.to === recipient && r.run === run);
      if (known && !opts.attempt) return { arisen: false, why: "repeat" };
      raised.push({ ...cause, task: cause.task ?? null, to: recipient, run, ...(opts.attempt && { attempt: opts.attempt }) });
      return { arisen: true, renewed: known };
    },
  };
  if (opts.told)
    // Nothing is sent here, so whatever was raised is still on its way (TeamWakes.told).
    causes.told = ({ reason, record }, session, run) => {
      const last = raised.findLast(
        (r) => r.reason === reason && r.run === run && (r.to ?? session) === session && (!record || r.subject.split(":")[0] === record),
      );
      return last ? { subject: last.subject, state: "coming", at: now, turn: null, askedBefore: false, after: { event: 0, plan: 0, turn: 0 } } : null;
    };
  const unread = new Set<string>();
  /** Sessions whose log can't be read: every try throws. */
  const broken = new Set<string>();
  const reads: string[][] = [];
  /** What the session hierarchy says of any two sessions. */
  const relation: { now: "none" | "related" | "unknown" } = { now: "none" };
  /** What messaging says of one session reaching another. */
  const contact: { now: "allow" | "hold" } = { now: "allow" };
  /** What the project's folder is, as it is read; null while it can't be. */
  const folder: { identity: string | null } = { identity: "root-identity" };
  /** Agents whose integration isn't given the tool that accepts an offer. */
  const without = new Set<string>();
  /** What happens while the logs are being read, once. */
  let meanwhile: (() => void | Promise<void>) | undefined;
  const logs: TurnLogs = {
    async refresh(sessions) {
      reads.push([...sessions]);
      const bad = sessions.find((session) => broken.has(session));
      if (bad) throw new Error(`The log of ${bad} can't be read.`);
      const then = meanwhile;
      meanwhile = undefined;
      await then?.();
    },
    look(sessions) {
      return new Set(sessions.filter((s) => !unread.has(s)));
    },
  };
  /** False: nothing records turns or reads logs in this engine. */
  const wired = { logs: true };
  const failures: unknown[] = [];
  const on = opts.team !== false;
  const runs: TeamRuns = new TeamRuns(db, {
    settings: (project) => claims.settings(project),
    reviewerChanged: (change) => claims.reviewerChanged(change),
    agentChanged: (change) => claims.agentChanged(change),
    acted: () => claims.runActed(),
    approved: (id) => claims.taskApproved(id),
    clock,
  });
  const streams = new Workstreams(db, { projects, sessions: () => "top", clock });
  const plans: TeamPlans = new TeamPlans(db, {
    state: ws,
    runs,
    workstreams: streams,
    settings: (project) => claims.settings(project),
    access: (principal, integration) => access.check(principal, integration).ok,
    sessionNow,
    review: () => claims.planReview(),
    offered: () => ({ requiredTrust: "routing" }),
    delegate: (id, scope, folder, at) => claims.delegateWithin(id, scope, folder, at),
    decided: (decision) => claims.planDecided(decision),
    clock,
  });
  const claims: WorkClaims = new WorkClaims(db, ws, {
    access,
    projectOf,
    projectNow,
    sessionNow,
    scopeIdentity: () => folder.identity,
    scopeProject: projectOf,
    contact: { check: () => contact.now, hierarchy: () => "ok" },
    related: () => relation.now,
    ...(on && {
      team: runs,
      plans,
      teamWork: {
        completed: (id: string, from: number, at: number) => runs.taskCompleted(id, from, at),
        causes,
        logs: () => (wired.logs ? logs : undefined),
        offered: (agent: string) => !without.has(agent),
        failed: (error: unknown) => failures.push(error),
      },
    }),
    clock,
  });
  const tools = new Map(workingStateTools(claims).map((t) => [t.name, t]));
  let n = 0;
  const keys = `w${++setups}-`;
  const trust = new Map<string, TrustLevel>();
  /** One call through a tool's own handler, as the relay's dispatcher makes it; then whatever the engine does next by itself. */
  const call = async (session: string, name: string, args: Record<string, unknown> = {}, workspace = P1): Promise<any> => {
    now += 10_000;
    const tool = tools.get(name)!;
    const principal = who(session, workspace, trust.get(session));
    const answer = await tool.run({
      principal,
      integration: principal.agent,
      args,
      idempotencyKey: `${keys}k${++n}`,
      meta: undefined,
      grantExpiresAt: 0,
    } as Parameters<typeof tool.run>[0]);
    await claims.teamSettled();
    return answer;
  };
  const rows = <T = any>(sql: string, ...params: Array<string | number>) => db.prepare(sql).all(...params) as T[];
  const s = {
    db,
    P,
    projectOf,
    access,
    listing,
    ws,
    runs,
    streams,
    plans,
    claims,
    tools,
    call,
    raised,
    unread,
    broken,
    unplaced,
    reads,
    wired,
    relation,
    contact,
    folder,
    without,
    trust,
    failures,
    rows,
    clock,
    /** The computer's clock is set back: what is written next reads earlier than what was written before. */
    clockBack(ms: number) {
      now -= ms;
    },
    asked: () => asked,
    /** The owner clears what the page shows a task needs them for: one act for each reason, or for the ones named. */
    clear(run: string, id: string, ...reasons: string[]) {
      const shown = () => claims.runTasks(run).find((t) => t.task === id)!;
      for (const reason of reasons.length ? reasons : shown().needsOwner) claims.clearMark(id, shown().mark, reason);
    },
    pass(ms: number) {
      now += ms;
    },
    during(what: () => void | Promise<void>) {
      meanwhile = what;
    },
    /**
     * What something would come to: it is done for real, by the calls anyone makes, and then all of it is undone. The
     * engine's own transactions become parts of one that is taken back.
     */
    async pretend<T>(what: () => T | Promise<T>): Promise<T> {
      const kept = { now, raised: raised.length, failures: failures.length, listing: [...listing], unread: [...unread], broken: [...broken] };
      let depth = 0;
      const around = Object.getOwnPropertyDescriptor(db, "exec"); // one inside another
      const exec = db.exec.bind(db);
      const nested = (sql: string) => {
        if (/^BEGIN/.test(sql)) exec(`SAVEPOINT pretended_${++depth}`);
        else if (sql === "COMMIT") exec(`RELEASE pretended_${depth--}`);
        else if (sql === "ROLLBACK") exec(`ROLLBACK TO pretended_${depth}; RELEASE pretended_${depth--}`);
        else exec(sql);
      };
      exec("SAVEPOINT pretended");
      Object.defineProperty(db, "exec", { value: nested, configurable: true });
      try {
        return await what();
      } finally {
        if (around) Object.defineProperty(db, "exec", around);
        else Reflect.deleteProperty(db, "exec");
        exec("ROLLBACK TO pretended; RELEASE pretended");
        now = kept.now;
        raised.length = kept.raised;
        failures.length = kept.failures;
        listing.clear();
        for (const [session, there] of kept.listing) listing.set(session, there);
        for (const [set, before] of [
          [unread, kept.unread],
          [broken, kept.broken],
        ] as const) {
          set.clear();
          for (const session of before) set.add(session);
        }
      }
    },
    /** Team on, the leader and both reviewers appointed, and a run with one approved plan. Returns the plan's task ids by key. */
    async begin(tasks: PlanTask[] = chain(), settings: Record<string, unknown> = {}) {
      claims.setSettings(P, { mode: "ask", team: "ask", ...settings });
      const leader = (await claims.designate(P, LEAD, TEAM_LEADER)).designation;
      for (const r of [REV, REV2]) await claims.designate(P, r, REVIEWS);
      const run = runs.start(P, { goal: "Ship the importer.", leader }).id;
      const ids = await s.plan(run, tasks);
      return { run, leader, ids };
    },
    async plan(run: string, tasks: PlanTask[]) {
      const proposal: PlanProposal = { schema: PLAN_SCHEMA, workstream: { create: { name: `Importer ${run}`, purpose: "" } }, tasks };
      const answer = await s.call(LEAD, "propose_plan", { run, designation: runs.run(run)!.leader, plan: proposal });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      const waiting = plans.waitingFor(run)!;
      // As the owner's route does: how the plan's sessions are listed is read just before the approval.
      await claims.readWaiting(plans.named(waiting.id));
      plans.approve(waiting.id, waiting.revision);
      const settled = JSON.stringify(rows("SELECT id, state FROM work_offers ORDER BY id"));
      await claims.teamSettled();
      assert.equal(JSON.stringify(rows("SELECT id, state FROM work_offers ORDER BY id")), settled, "the approval itself made every offer it could");
      return Object.fromEntries(tasks.map((t) => [t.key, planTaskId(run, t.key)])) as Record<string, string>;
    },
    /** A task as a session's own list_tasks shows it. */
    async sees(session: string, id: string) {
      const view = await s.call(session, "list_tasks");
      return view.tasks.find((t: { id: string }) => t.id === id);
    },
    /** What the project's plan and board name as shown there of a proposal: what a confirmation from there sends. */
    onBoard: (proposal: unknown) => claims.board().tasks.find((t) => t.proposal?.id === proposal)?.proposal?.shown,
    /** The owner confirms it there, as it is shown now. */
    confirm: (proposal: unknown) => claims.decideProposal(proposal, true, s.onBoard(proposal)),
    pendingOffer: (id: string) => rows("SELECT * FROM work_offers WHERE task = ? AND state = 'pending'", id)[0],
    /** The named worker accepts the plan's offer it sees. */
    async accept(session: string, id: string) {
      const offer = (await s.sees(session, id))?.offer;
      assert.ok(offer, `${session} sees an offer of ${id}`);
      const answer = await s.call(session, "claim_task", { task: id, offer: offer.id });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      return answer.claim as string;
    },
    /** One turn of a session, measured, with the files it changed. `to` null leaves it open. */
    turn(
      session: string,
      from: number,
      to: number | null,
      files: Array<string | { path: string; status?: string; attributed?: boolean }> = [],
      status = "complete",
    ) {
      let changes: number | null = null;
      if (to !== null) {
        const list = files.map((f) => (typeof f === "string" ? { path: f, status: "M", attributed: true } : { status: "M", attributed: true, ...f }));
        changes = Number(
          db
            .prepare("INSERT INTO turn_changes(session, turn_at, end_at, status, files) VALUES (?, ?, ?, ?, ?)")
            .run(session, from, to, status, JSON.stringify(list)).lastInsertRowid,
        );
      }
      const id = Number(
        db
          .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, changes, changes_id, folder) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          // Each session in a folder of its own: with two in one, or in one that isn't known, no change would be anybody's.
          .run(session, from, to, to === null ? null : "finished", to === null ? null : "log", to === null ? "pending" : "recorded", changes, session)
          .lastInsertRowid,
      );
      s.check(id, to === null ? "under-way" : "complete");
      return id;
    },
    /** What a look at the turn's folder from before it found beside its measurement (src/team-baselines.ts). */
    check(turn: number, state: "under-way" | "complete" | "failed" = "complete", files: TeamFinding["files"] = []) {
      if (claims.settings(P).team === "off") return; // nothing looks at a folder then
      db.prepare("INSERT OR IGNORE INTO team_turn_checks(turn, state) VALUES (?, 'under-way')").run(turn);
      if (state !== "under-way")
        db.prepare("UPDATE team_turn_checks SET state = ?, files = ? WHERE turn = ?").run(state, state === "complete" ? JSON.stringify(files) : null, turn);
    },
    /** A turn recorded as open ends, measured, with these files. */
    close(id: number, at: number, files: Array<string | { path: string; status?: string }> = []) {
      const { session, started_at: from } = rows("SELECT session, started_at FROM turn_records WHERE id = ?", id)[0];
      const changes = db
        .prepare("INSERT INTO turn_changes(session, turn_at, end_at, status, files) VALUES (?, ?, ?, 'complete', ?)")
        .run(
          session,
          from,
          at,
          JSON.stringify(files.map((f) => ({ status: "M", attributed: true, ...(typeof f === "string" ? { path: f } : f) }))),
        ).lastInsertRowid;
      db.prepare("UPDATE turn_records SET ended_at = ?, ended = 'finished', closed_by = 'log', changes = 'recorded', changes_id = ? WHERE id = ?").run(
        at,
        changes,
        id,
      );
      if (rows("SELECT state FROM team_turn_checks WHERE turn = ?", id)[0]?.state === "under-way") s.check(id);
    },
    /**
     * The worker's completion proposal with a report that meets every criterion, inside a measured turn of its own: it
     * is open while the proposal is made, and the engine hears that it ended.
     */
    async propose(session: string, id: string, claim: string, files: Array<string | { path: string; status?: string }> = ["src/importer.ts"], measured = true) {
      const t = ws.task(id)!;
      const turn = measured ? s.turn(session, clock(), null) : null;
      const answer = await s.call(session, "report_progress", {
        claim,
        proposal: {
          revision: t.revision,
          evidence: [{ label: "check", ref: "npm run check" }],
          report: { revision: t.revision, criteria: t.acceptance.map((_, index) => ({ index, status: "met", evidence: [0] })) },
        },
      });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      if (turn !== null) {
        s.close(turn, clock(), files);
        claims.turnsChanged();
        await claims.teamSettled();
      }
      return answer.proposal as string;
    },
    /** A reviewer takes a proposal and gives its verdict. */
    async review(session: string, proposal: string, verdict: "approved" | "changes-requested" = "approved") {
      const designation = rows("SELECT id FROM work_designations WHERE session = ? AND state = 'live'", session)[0]?.id ?? "none";
      const taken = await s.call(session, "review_task", { designation, proposal });
      if (!taken.ok) return taken;
      return s.call(session, "review_task", {
        review: taken.review,
        verdict,
        findings: verdict === "approved" ? [] : [{ blocking: true, criterion: 0, text: "It doesn't." }],
        summary: "Looked.",
      });
    },
    view: (run: string, id: string) => claims.runTasks(run).find((t) => t.task === id) as TeamTaskView,
    marks: (id: string) => JSON.parse(rows("SELECT needs_owner FROM team_run_tasks WHERE task = ?", id)[0].needs_owner) as NeedsOwnerReason[],
    /** Whether a session could take a review of a task, as the wake-ups ask it. */
    may: (session: string, id: string) => claims.reviewerStop(session, id) === null,
    /** Whether a run asks this session now for something its tool would let it do. */
    owes: (run: string, id: string, reason: string, session: string) =>
      claims.owes(run, id).some((o) => o.reason === reason && o.session === session && o.stop === null),
    causesFor: (reason: string, id?: string) => raised.filter((c) => c.reason === reason && (id === undefined || c.task === id)),
    /**
     * Every row of every Team table: what may not change while Team is off. Not the plan calls counted against the
     * hourly limit, nor when sessions were seen: housekeeping lets both expire, whatever the setting.
     */
    teamRows: () =>
      Object.fromEntries(
        rows<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'team%' AND name NOT IN ('team_plan_calls', 'team_sightings') ORDER BY name",
        ).map(({ name }) => [name, rows(`SELECT * FROM ${name}`).map((r) => ({ ...r }))]),
      ),
    /** The owner offers a task again, as the page showed what ended. */
    offerAgain: (run: string, id: string) => claims.offerAgain(id, s.view(run, id).listed?.id),
    /** Time goes by with the holder at work: a note now and then, so its claim doesn't lapse. */
    async holding(session: string, claim: string, days: number) {
      for (let h = 0; h < days * 24; h += 20) {
        now += 20 * HOUR;
        claims.sweep();
        const said = await s.call(session, "report_progress", { claim, note: `Hour ${h}.` });
        assert.equal(said.ok, true, JSON.stringify(said));
      }
    },
    edit(id: string, change: Record<string, unknown>) {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = ws.task(id)!;
      return ws.update({ ...input, ...change }, revision);
    },
  };
  return s;
}

// ---- outside a run, nothing changed ----

/**
 * Work as it was before Team, in a project with Team off: an owner's offer, a request bound to it, an approval, a
 * report, a review and a confirmation. Every answer an agent got and every event recorded, with ids and times left out.
 */
export async function ordinary(s: ReturnType<typeof setup>) {
  const said: unknown[] = [];
  const say = (what: string, value: unknown) => said.push([what, value]);
  s.ws.create([
    { id: "a", title: "A", objective: "Do a.", acceptance: ["a works"], project: s.P },
    { id: "b", title: "B", objective: "Do b.", acceptance: ["b works"], project: s.P, dependencies: ["a"] },
  ]);
  s.claims.setSettings(s.P, { mode: "ask" });
  await s.claims.designate(s.P, REV, REVIEWS);
  const offer = await s.claims.offer("a", 1, W1);
  say("offered", await s.call(W1, "list_tasks"));
  say("not offered", (await s.call(OUT, "list_tasks")).tasks);
  say("others ask", await s.call(OUT, "claim_task", { task: "a" }));
  const asked = await s.call(W1, "claim_task", { task: "a", offer: offer.offer });
  say("asked", asked);
  say("approved", await s.claims.decideRequest(asked.request, true));
  const claim = s.rows("SELECT id FROM work_claims")[0].id;
  say("blocked", await s.call(W1, "report_progress", { claim, progress: "blocked", blocker: "Waiting." }));
  const proposal = await s.propose(W1, "a", claim);
  say("proposed", (await s.call(W1, "list_tasks")).tasks[0].claim);
  say("reviewed", await s.review(REV, proposal));
  s.claims.sweep();
  await s.claims.sweepOffers();
  await s.claims.teamSettled();
  say("status after an approving review", s.ws.task("a")!.status);
  say("confirmed", s.confirm(proposal).state);
  s.claims.sweep();
  await s.claims.teamSettled();
  say("after", (await s.call(W1, "list_tasks")).tasks);
  say(
    "events",
    s
      .rows("SELECT action, outcome, reason, actor FROM work_events ORDER BY seq")
      .map((e) => [e.action, e.outcome, e.reason, JSON.parse(e.actor).kind].join(" ")),
  );
  say(
    "audit",
    s.rows("SELECT actor, action, subject, outcome FROM audit_log ORDER BY id").map((e) => [JSON.parse(e.actor).kind, e.action, e.outcome].join(" ")),
  );
  const ids = new Map<string, string>();
  return JSON.parse(
    JSON.stringify(said)
      .replaceAll(JSON.stringify(s.P).slice(1, -1), "P")
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? (ids.set(id, `#${ids.size + 1}`), ids.get(id) as string))
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T"),
  );
}

/** Each thing the owner is told they can do about a task, as their page does it. Each fails where it isn't let through. */
export const ownerActs = (s: ReturnType<typeof setup>, run: string, v: TeamTaskView): Record<string, () => unknown> => {
  const part = s.rows("SELECT scope FROM work_task_scopes WHERE task = ?", v.task)[0]?.scope as string;
  const scoped = async (request: Record<string, unknown>) =>
    s.claims.applyScope(s.claims.previewScope({ project: s.P, scope: part, ...request } as Parameters<typeof s.claims.previewScope>[0]).token);
  return {
    "approve-task": () => s.runs.approveTask(v.task, s.ws.task(v.task)!.revision),
    /** One press, or two where the first finds a log or a folder that can't be read: then that is new in what it shows. */
    confirm: async () => {
      const first = await s.claims.confirmProposal(v.proposal!.id, v.proposal!.shown);
      if (first.reason !== "changed-since-shown") return assert.equal(first.state, "confirmed");
      const now = s.view(run, v.task);
      const added = now.found.filter((f) => !v.found.some((x) => isDeepStrictEqual(x, f))).map((f) => f.why);
      assert.ok(added.length > 0 && added.every((why) => ["log-unread", "folder-unread"].includes(why)), `the first press found ${added.join()}`);
      assert.equal((await s.claims.confirmProposal(v.proposal!.id, now.proposal!.shown)).state, "confirmed");
    },
    decline: () => assert.equal(s.claims.decideProposal(v.proposal!.id, false).state, "declined"),
    "end-claim": () => s.claims.revokeClaim(v.claim!.id),
    "name-worker": () => s.runs.setAgent(v.task, v.reservedFor === W1 ? OUT : W1),
    release: () => s.runs.setAgent(v.task, null),
    "offer-again": () => s.offerAgain(run, v.task),
    "name-reviewer": () => s.runs.setReviewer(v.task, v.reviewer === REV ? REV2 : REV),
    "give-role": () => (part ? scoped({ kind: "grant", role: REVIEWS, session: v.reviewer }) : s.claims.designate(s.P, v.reviewer!, REVIEWS)),
    "clear-mark": () =>
      s.claims.clearMark(
        v.task,
        v.mark,
        v.needsOwner.find((r) => r !== "unassignable"),
      ),
    "delegate-task": () => scoped({ kind: "delegate", task: v.task }),
    // Open, in the project, and after nothing that nobody will ever do.
    "edit-task": () =>
      s.edit(v.task, {
        status: "open",
        blocker: null,
        project: s.P,
        dependencies: s.ws.task(v.task)!.dependencies.filter((d) => s.ws.task(d)?.status !== "cancelled"),
      }),
    "stop-run": () => s.runs.stop(run),
  };
};
