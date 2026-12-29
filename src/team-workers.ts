// Worker creation is a separate, short-lived desktop grant. It never authenticates a session,
// approves a claim or authorizes delivery. A native conversation remains under the owner's control.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { openingWorkers, WORKER_MODEL } from "./team-worker-schema.ts";
import { AuditLog } from "./messaging/audit.ts";
import { meetsTrust, sessionKey } from "./messaging/principal.ts";
import { LaunchRefusal, PinChanged, type NativeStarts, type WorkerPin, type WorkerStart } from "./native-start.ts";
import { assertParticipant, executionMode, targetEpoch } from "./team-execution.ts";
import { approvedRunTaskOf, hiddenScope, type TeamRuns } from "./team-runs.ts";
import type { TeamWakes } from "./team-wakes.ts";
import { WORKER_MINUTES, type WorkerAction, type WorkerOwner, type WorkerPolicy, type WorkerView } from "./team-worker-api.ts";
import { askFirst, writeTransaction } from "./transaction.ts";
import type { AgentCaller, WorkClaims } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";

interface Dependencies {
  runs: TeamRuns;
  claims: WorkClaims;
  starts: Pick<NativeStarts, "delegate" | "resume" | "sameModel" | "unverified">;
  wakes: Pick<TeamWakes, "workerCapacity" | "workerReady" | "workerCurrent">;
  tools: (agent: string) => boolean;
  adapters: () => Array<{ id: string; startup: string }>;
  unavailable: (session: string) => Promise<boolean>;
  unavailableNow: (session: string) => boolean;
  idle: (session: string) => Promise<boolean>;
  /**
   * Until when the owner's policy for a run stands now (src/team-autonomy.ts), or null with none. A delegation longer
   * than an hour is given only inside that time. Absent: none is longer than an hour.
   */
  window?: (run: string) => number | null;
  onChange: () => void;
  clock?: () => number;
}
interface Scope {
  run: string;
  task: string;
  revision: number;
  designation: string;
}
interface Grant extends Omit<Scope, "designation"> {
  id: string;
  leader: string;
  binding: string;
  replacement: string | null;
  released: number | null;
  expires: number;
  simultaneous: number;
  total: number;
  reuse: string;
  choices: string;
  pins: string;
  revoked: number | null;
}
/**
 * One per choice of a grant, written with it (team_worker_grants.pins) and never given to an agent or a browser.
 * With an installation: what a restart compares the choice with (WorkerPin). `late`: its adapter confirms the model
 * only after a first turn. `accepted`: the owner accepted that for this choice of this grant. `retired`: after a
 * restart it was no longer what the owner reviewed, and nothing is created on it under this grant again.
 */
type Pin = Pick<WorkerPin, "id" | "model"> & Partial<WorkerPin> & { late?: true; accepted?: true; retired?: string };
type Choice = { id: string; model: string };
const same =
  (c: Choice) =>
  (other: Choice): boolean =>
    other.id === c.id && other.model === c.model;
const ACCEPT = "worker-model-accept";
const WITHDRAW = "worker-model-withdraw";
const RESUMED = "worker-grant-resumed";
/** How long a choice that couldn't be asked about waits before it is asked about again. */
const RECHECK_MS = 60_000;
interface Receipt {
  id: string;
  caller: string;
  task: string;
  request: string;
  payload: string;
  permission: string | null;
  session: string | null;
  offer: string | null;
  action: string;
  state: string;
  updated: number;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const deny = (code = "worker-unavailable"): never => {
  throw new ClaimError(code, "This worker action is unavailable. Refresh Team and check the task, permissions and worker state.");
};
const result = (r: Receipt) => ({ ok: r.state !== "refused", id: r.id, state: r.state, offer: r.offer });
const open = "('reserved','opening','waiting','assigned','quarantined')";
const providerOf = (s: string) => s.split(":")[0];
type Lease = { id: string; model: string; start: WorkerStart };

/** Whether a run's history says a worker created on this choice ran another model than the one approved. */
function modelDiffers(db: Db, run: string, { id, model }: Choice): boolean {
  return !!db
    .prepare(`SELECT 1 FROM team_run_events WHERE run=? AND action='${WORKER_MODEL}' AND json_extract(detail,'$.same')=0
      AND json_extract(detail,'$.provider') IS ? AND json_extract(detail,'$.model') IS ? LIMIT 1`)
    .get(run, id, model);
}

/** A run's creations as a grant's two bounds count them: those that hold a place now, and all that ever started. */
function creations(db: Db, run: string, except = ""): { open: number; started: number } {
  const count = db
    .prepare(`SELECT count(*) total,count(*) FILTER(WHERE state IN ${open}) active
      FROM team_worker_requests WHERE run=? AND action='create' AND state NOT IN ('refused','cancelled','reserved') AND id<>?`)
    .get(run, except) as { total: number; active: number };
  return { open: Number(count.active), started: Number(count.total) };
}

/** One delegation that stands, as the readiness check reads it (src/team-overnight.ts). Ids and numbers only. */
export interface WorkerDelegation {
  grant: string;
  task: string;
  /** When it ends by itself. */
  expires: number;
  simultaneous: number;
  total: number;
  /** The run's creations against those two bounds: how many hold a place now, and how many ever started. */
  open: number;
  started: number;
  /** How many choices it names, and how many sessions the owner listed for it. */
  choices: number;
  reuse: number;
  /** Whether it was given to the leader the run has now. One given to an earlier leader can't be used by this one. */
  current: boolean;
  /**
   * Its choices nothing is created on any more: `retired` after a restart found it no longer what the owner reviewed
   * (with the recorded word for why), or `model-differs` where a worker of the run ran another model than approved.
   */
  refused: Array<{ id: string; model: string; reason: string }>;
}

/**
 * A run's worker delegations that stand at a time: not revoked and not past their end, each with what is left of its
 * bounds and the choices that were refused. Null for a run that can have none: only a workstream's run in a project
 * whose workstreams run independently can (TeamWorkers.scope). SELECTs only: it ends nothing that ran out and reads
 * no model, as the owner's own view does on its way. Whether the engine holds a grant's choices after a restart is
 * decided at its leader's next call and is not said here.
 */
export function workerDelegations(db: Db, run: string, now: number): WorkerDelegation[] | null {
  const r = db.prepare("SELECT project, leader, leader_scope FROM team_runs WHERE id=?").get(run) as
    | { project: string; leader: string | null; leader_scope: string }
    | undefined;
  if (!r || !r.leader_scope || executionMode(db, r.project) !== "workstreams") return null;
  const grants = db
    .prepare(
      "SELECT id, task, leader, expires, simultaneous, total, reuse, choices, pins FROM team_worker_grants WHERE run=? AND revoked IS NULL AND expires>? ORDER BY expires, id",
    )
    .all(run, now) as unknown as Grant[];
  const count = creations(db, run);
  return grants.map((g) => {
    const choices = JSON.parse(g.choices) as Choice[];
    const pins = JSON.parse(g.pins) as Pin[];
    return {
      grant: g.id,
      task: g.task,
      expires: Number(g.expires),
      simultaneous: Number(g.simultaneous),
      total: Number(g.total),
      ...count,
      choices: choices.length,
      reuse: (JSON.parse(g.reuse) as string[]).length,
      current: g.leader === r.leader,
      refused: choices.flatMap((c) => {
        const retired = pins.find(same(c))?.retired;
        return modelDiffers(db, run, c) ? [{ ...c, reason: "model-differs" }] : retired ? [{ ...c, reason: retired }] : [];
      }),
    };
  });
}

export class TeamWorkers {
  private readonly db: Db;
  private readonly deps: Dependencies;
  private readonly now: () => number;
  private readonly leases = new Map<string, Lease[]>();
  private readonly dispatching = new Set<string>();
  /** One check of a grant's choices at a time (resume). */
  private readonly resuming = new Map<string, Promise<void>>();
  /** When a grant whose choices couldn't all be asked about is asked about again. */
  private readonly retry = new Map<string, number>();

  constructor(db: Db, deps: Dependencies) {
    this.db = db;
    this.deps = deps;
    this.now = deps.clock ?? Date.now;
    // A process restart loses the pinned installations, and nothing here guesses what a client did meanwhile. A grant
    // that still stands in the ledger is left as it is, with nothing held for it in memory: no act is taken under it
    // until each choice was compared again with what the owner reviewed (resume). Its end, its counts and the run's
    // turns are the ledger's and are not touched. What ended stays ended: one that ran out while the engine was
    // stopped is revoked here, and so is one from before a grant wrote down what to compare with: it names choices
    // and has nothing written for them. A grant with no choice at all, for sessions the owner listed, is no such
    // grant: it has nothing to compare, stands, and is taken up like the others at the leader's next call (recheck).
    // Nothing is ever dispatched again: a reservation never reached a client and is cancelled, and a start that was
    // on its way may have, so it holds its place until the owner has looked. An offer that was made before the
    // restart is no new act: it stands and ends with its grant in the ledger, as while the engine ran
    // (WorkClaims, "task-offered" and settleDue), and after going back to a checkpoint every grant is over
    // (src/deployment/reconcile.ts, endPolicies).
    const now = this.now();
    const stale = db
      .prepare(`SELECT 1 FROM team_worker_grants WHERE revoked IS NULL AND (expires<=? OR (pins='[]' AND choices<>'[]'))
      UNION ALL SELECT 1 FROM team_worker_requests WHERE state='reserved' OR (action='create' AND state='opening') LIMIT 1`)
      .get(now);
    if (stale)
      writeTransaction(db, () => {
        db.prepare("UPDATE team_worker_grants SET revoked=? WHERE revoked IS NULL AND (expires<=? OR (pins='[]' AND choices<>'[]'))").run(now, now);
        db.prepare("UPDATE team_worker_requests SET state='cancelled',updated=? WHERE state='reserved'").run(now);
        db.prepare("UPDATE team_worker_requests SET state='quarantined',updated=? WHERE action='create' AND state='opening'").run(now);
      });
  }

  /** Pins grant no access after expiry, even before this maintenance pass runs. */
  private expire() {
    const now = this.now();
    if (this.db.prepare("SELECT 1 FROM team_worker_grants WHERE revoked IS NULL AND expires<=? LIMIT 1").get(now))
      this.db.prepare("UPDATE team_worker_grants SET revoked=? WHERE revoked IS NULL AND expires<=?").run(now, now);
    const current = this.db.prepare("SELECT 1 FROM team_worker_grants WHERE id=? AND revoked IS NULL");
    for (const id of new Set([...this.leases.keys(), ...this.retry.keys()]))
      if (!current.get(id)) {
        this.leases.delete(id);
        this.retry.delete(id);
      }
  }

  private note(run: string, action: string, actor: "owner" | "engine", detail: Record<string, unknown>) {
    this.db
      .prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES (?, ?, ?, ?, ?)")
      .run(run, action, actor, JSON.stringify(detail), this.now());
  }

  /** Whether the run's history says a worker created on this choice ran another model than the one approved. */
  private differs(run: string, choice: Choice): boolean {
    return modelDiffers(this.db, run, choice);
  }

  /**
   * Whether the owner's acceptance for this run covers the choice now: the last word on it is an acceptance, and no
   * worker of the run ran another model on it since any acceptance. Read where it is needed, so a withdrawal counts
   * from the next creation.
   */
  private accepted(run: string, choice: Choice): boolean {
    if (this.differs(run, choice)) return false;
    const last = this.db
      .prepare(`SELECT action FROM team_run_events WHERE run=? AND action IN ('${ACCEPT}','${WITHDRAW}')
      AND json_extract(detail,'$.provider') IS ? AND json_extract(detail,'$.model') IS ? ORDER BY seq DESC LIMIT 1`)
      .get(run, choice.id, choice.model);
    return last?.action === ACCEPT;
  }

  /**
   * By which of the owner's two acceptances a choice whose model is confirmed only after a first turn may start, or be
   * offered its first task, now. They are two things, and neither is read for the other. The tick on this choice of
   * this grant was written with the grant: it stands as long as that grant does and ends with it, and covers no other
   * grant. The acceptance for the run is no part of any grant: the owner can withdraw it, and it is the run's history
   * that says whether it stands. Both are read from the ledger by the check that asks, each time, and nothing is kept
   * of an earlier answer. Null: neither stands.
   */
  private acceptance(grant: string, run: string, choice: Choice): "grant" | "run" | null {
    const row = this.db.prepare("SELECT pins FROM team_worker_grants WHERE id=? AND run=? AND revoked IS NULL").get(grant, run);
    if (row && (JSON.parse(String(row.pins)) as Pin[]).find(same(choice))?.accepted) return "grant";
    return this.accepted(run, choice) ? "run" : null;
  }

  /**
   * What stops a worker on this choice, as far as its model goes: from being created, and from being offered its
   * first task once it was. One fixed word, or null. Asked by each of those checks for itself.
   */
  private modelStop(grant: string, run: string, choice: Choice, start: Pick<WorkerStart, "modelUnverified">): string | null {
    if (this.differs(run, choice)) return "model-differs";
    return start.modelUnverified && !this.acceptance(grant, run, choice) ? "model-not-accepted" : null;
  }

  /**
   * The model a created worker really ran, read once its client's records name one (what the engine indexed of its
   * transcript: the first model named). Only for a choice whose adapter confirms the model after a first turn. What
   * was approved, what ran and whether its adapter calls them the same go into the run's history, once for a
   * creation. From a difference on, nothing is created on that choice in the run (differs, and storage).
   */
  private readModels(run: string) {
    const unread = () =>
      this.db
        .prepare(`SELECT q.id, q.session, q.payload, g.pins FROM team_worker_requests q JOIN team_worker_grants g ON g.id=q.permission
        WHERE q.run=? AND q.action='create' AND q.session IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM team_run_events e WHERE e.run=q.run AND e.action='${WORKER_MODEL}' AND json_extract(e.detail,'$.creation')=q.id)`)
        .all(run)
        .flatMap((row) => {
          const made = JSON.parse(String(row.payload)) as { provider: string; model: string };
          const choice = { id: made.provider, model: made.model };
          if (!(JSON.parse(String(row.pins)) as Pin[]).find(same(choice))?.late) return [];
          const said = this.db.prepare("SELECT model FROM events WHERE session=? AND model<>'Unknown' ORDER BY at, key LIMIT 1").get(String(row.session));
          return said ? [{ creation: String(row.id), choice, ran: String(said.model) }] : [];
        });
    if (!unread().length) return;
    this.write(() => {
      for (const { creation, choice, ran } of unread())
        this.note(run, WORKER_MODEL, "engine", {
          creation,
          provider: choice.id,
          model: choice.model,
          ran,
          same: this.deps.starts.sameModel(choice.id, choice.model, ran) ? 1 : 0,
        });
    });
  }

  /** Whether a grant that stands has still to be compared with what the owner reviewed, or is to be asked about again now. */
  private due(grant: string): boolean {
    const at = this.retry.get(grant);
    return at === undefined ? !this.leases.has(grant) : at <= this.now();
  }

  private resume(grant: Grant): Promise<void> {
    const running = this.resuming.get(grant.id);
    if (running) return running;
    const work = this.recheck(grant).finally(() => this.resuming.delete(grant.id));
    this.resuming.set(grant.id, work);
    return work;
  }

  /**
   * After a restart, before anything is done under a grant again: each of its choices is compared with what was
   * written down when the owner gave it (NativeStarts.resume), and only then held as before the restart. A choice
   * that reads differently is retired in the grant's own record and never asked about again. One that can't be asked
   * about now is left, and asked about again a minute later at the earliest. The grant itself is read again after
   * everything that was awaited: one that was revoked or ran out meanwhile, or whose scope is no longer the one it
   * was given for, gets nothing. Nothing here extends a grant, resets a count or starts anything.
   */
  private async recheck(grant: Grant) {
    const project = String(this.db.prepare("SELECT project FROM team_runs WHERE id=?").get(grant.run)?.project ?? "");
    const held = this.leases.get(grant.id) ?? [];
    const found: Array<{ pin: Pin; start?: WorkerStart; retired?: string }> = [];
    let later = false;
    // Only a choice the grant itself names is compared: what is written down to compare with approves nothing.
    // A grant for sessions the owner listed, with no choice, has nothing to compare and no client to ask: it is taken
    // up by the write below alone, after the same reading of the grant and its scope, and each listed session is
    // checked at each act as it always was (possible, and the offer's own rules). No worker is created under it.
    const approved = JSON.parse(grant.choices) as Choice[];
    for (const pin of JSON.parse(grant.pins) as Pin[]) {
      if (pin.retired || !approved.some(same(pin)) || held.some(same(pin))) continue;
      if (!pin.installation || !pin.identity || pin.retained === undefined) {
        found.push({ pin, retired: "not-kept" });
        continue;
      }
      try {
        const accepted = this.acceptance(grant.id, grant.run, pin) !== null;
        found.push({ pin, start: await this.deps.starts.resume(project, pin as WorkerPin, grant.expires, accepted) });
      } catch (error) {
        if (error instanceof PinChanged) found.push({ pin, retired: "changed" });
        else later = true;
      }
    }
    this.write(() => {
      const now = this.now();
      const row = this.db.prepare("SELECT * FROM team_worker_grants WHERE id=? AND revoked IS NULL AND expires>?").get(grant.id, now) as unknown as
        | Grant
        | undefined;
      if (!row) return;
      this.retry.set(grant.id, now + RECHECK_MS);
      try {
        if (this.scope({ run: row.run, task: row.task, revision: row.revision, designation: row.leader }).binding !== row.binding) return;
      } catch {
        return;
      }
      const pins = JSON.parse(row.pins) as Pin[];
      const leases = [...(this.leases.get(grant.id) ?? [])];
      const active: Choice[] = [];
      const inactive: Array<Choice & { reason: string }> = [];
      for (const { pin, start, retired } of found) {
        const entry = pins.find(same(pin));
        if (!entry || entry.retired || leases.some(same(pin))) continue;
        if (!start) {
          entry.retired = retired;
          inactive.push({ id: pin.id, model: pin.model, reason: retired ?? "changed" });
          continue;
        }
        try {
          start.current();
        } catch {
          later = true;
          continue;
        }
        // Read again here, after everything that was awaited: an acceptance that was withdrawn meanwhile holds nothing.
        if (start.modelUnverified && !this.acceptance(grant.id, row.run, pin)) {
          later = true;
          continue;
        }
        leases.push({ id: pin.id, model: pin.model, start });
        active.push({ id: pin.id, model: pin.model });
      }
      if (inactive.length) this.db.prepare("UPDATE team_worker_grants SET pins=? WHERE id=?").run(JSON.stringify(pins), grant.id);
      // `reuse`: how many sessions the owner listed. With no choice at all the grant is for those alone.
      if (!this.leases.has(grant.id) || active.length || inactive.length)
        this.note(row.run, RESUMED, "engine", { grant: grant.id, task: row.task, active, inactive, reuse: (JSON.parse(row.reuse) as string[]).length });
      this.leases.set(grant.id, leases);
      if (!later) this.retry.delete(grant.id);
    });
  }

  /**
   * On the way into a leader's act: its authority is checked first, as the act itself checks it, and only then is a
   * grant of its task that the engine holds nothing for compared again, and are its workers' models read. So no
   * client is asked anything for a caller that may not act, and never by a timer.
   */
  private async recover(caller: AgentCaller, a: WorkerAction) {
    const grant = this.db.prepare("SELECT * FROM team_worker_grants WHERE task=? AND run=? AND revoked IS NULL AND expires>?").get(a.task, a.run, this.now()) as
      | Grant
      | undefined;
    if (!grant) return;
    writeTransaction(this.db, () => this.scope(a, caller));
    if (this.due(grant.id)) await this.resume(grant);
    this.readModels(a.run);
  }

  /** Whether a worker can be created on one of a grant's choices now, and one fixed word for why not. */
  private startable(run: string, grant: Grant, choice: Choice): { available: boolean; reason?: string } {
    const no = (reason: string) => ({ available: false, reason });
    const pin = (JSON.parse(grant.pins) as Pin[]).find(same(choice));
    if (this.differs(run, choice)) return no("model-differs");
    const lease = this.leases.get(grant.id)?.find(same(choice));
    if (pin?.retired || !lease) return no("inactive");
    if (lease.start.modelUnverified && !this.acceptance(grant.id, run, choice)) return no("not-accepted");
    if (!this.deps.tools(choice.id)) return no("unavailable");
    try {
      lease.start.current();
    } catch {
      return no("unavailable");
    }
    return { available: true };
  }

  /** The run's creations against a grant's two bounds: what a leader that raises or lowers its number of workers has left. */
  private limits(run: string, grant: Pick<Grant, "simultaneous" | "total">, except = "") {
    return { simultaneous: grant.simultaneous, total: grant.total, ...creations(this.db, run, except) };
  }

  listed() {
    return this.db
      .prepare("SELECT DISTINCT project FROM team_runs WHERE leader_scope<>'' AND leader IS NOT NULL AND state='running'")
      .all()
      .some((r) => executionMode(this.db, String(r.project)) === "workstreams");
  }

  private write<T>(fn: () => T): T {
    askFirst(this.db);
    const value = writeTransaction(this.db, fn);
    this.deps.onChange();
    return value;
  }

  private scope(s: Scope, caller?: AgentCaller) {
    const context = approvedRunTaskOf(this.db, s.task);
    if (
      !context ||
      context.task.revision !== s.revision ||
      context.run.id !== s.run ||
      context.run.leader !== s.designation ||
      !context.run.leaderSession ||
      context.run.state !== "running" ||
      context.run.turnsUsed >= context.run.turnLimit ||
      this.deps.runs.pausedAll().paused
    )
      return deny();
    const { project, leaderSession } = context.run;
    if (executionMode(this.db, project) !== "workstreams") return deny();
    const row = this.db
      .prepare(`SELECT t.scope,t.version,t.generation,t.identity,json_extract(w.body,'$.title') AS title
      FROM work_task_scopes t JOIN work_tasks w ON w.id=t.task JOIN team_runs r ON r.id=? AND r.leader_scope=t.scope
      JOIN work_designations d ON r.leader=d.id AND d.state='live' AND d.scope=t.scope AND d.scope_identity=t.identity
      WHERE t.task=? AND t.suspended=0 AND t.scope<>''`)
      .get(s.run, s.task) as { scope: string; version: number; generation: string; identity: string; title: string } | undefined;
    if (!row || hiddenScope(this.db, row.scope) || this.deps.claims.projectIdentity(project) !== row.identity) return deny();
    if (caller) {
      if (!caller.current?.() || !meetsTrust(caller.principal.trust, "corroborated") || sessionKey(caller.principal) !== leaderSession) return deny();
      this.deps.claims.checkDesignation(caller, project, s.designation, "oversee");
      if (this.deps.claims.anonymousTo(caller, project).has(s.task)) return deny("review-separation");
      assertParticipant(this.db, s.run, leaderSession);
    }
    // No recursively delegated workers. An owner can make an independent appointment outside this capability.
    if (this.db.prepare("SELECT 1 FROM team_worker_requests WHERE session=? AND action='create'").get(leaderSession)) return deny();
    return {
      project,
      leaderSession,
      title: row.title,
      epoch: targetEpoch(this.db, project, row.scope),
      agent: context.task.agent,
      reviewer: context.task.reviewer,
      binding: hash([s.run, s.task, s.revision, s.designation, row.scope, row.generation, row.version, row.identity]),
    };
  }

  private possible(session: string, s: Scope, project: string, created = false) {
    if (!created && this.db.prepare("SELECT 1 FROM team_worker_requests WHERE action='create' AND state<>'released' AND session=?").get(session)) return false;
    if (!this.deps.tools(providerOf(session)) || !this.deps.wakes.workerCurrent(session, project)) return false;
    if (
      this.db
        .prepare("SELECT 1 FROM work_designations WHERE session=? AND state='live' UNION SELECT 1 FROM work_reviews WHERE session=? AND task=?")
        .get(session, session, s.task)
    )
      return false;
    if (this.db.prepare("SELECT 1 FROM team_run_tasks WHERE run=? AND reviewer=?").get(s.run, session)) return false;
    try {
      assertParticipant(this.db, s.run, session);
      return true;
    } catch {
      return false;
    }
  }

  /** Assigning a session without a designation doesn't change the scope epoch. Bind the owner's
   * selection to this task's append-only history as well, including a change back to the same name. */
  private selection({ run, task }: Pick<Scope, "run" | "task">, info: ReturnType<TeamWorkers["scope"]>) {
    const assignment = this.db
      .prepare(`SELECT max(seq) AS generation FROM team_run_events
      WHERE run=? AND action IN ('set-agent','set-reviewer') AND json_extract(detail,'$.task')=?`)
      .get(run, task);
    return hash([info.binding, info.epoch, info.agent, info.reviewer, assignment?.generation ?? 0]);
  }

  private async view(run: string) {
    const r = this.db.prepare("SELECT project,leader FROM team_runs WHERE id=?").get(run) as { project: string; leader: string | null } | undefined;
    if (!r) return deny();
    const project = r.project;
    const candidates = await this.deps.claims.candidates(project);
    const tasks = this.deps.runs.tasks(run).flatMap(({ task, revision }) => {
      if (!r.leader) return [];
      const scope = { run, task, revision, designation: r.leader };
      try {
        const info = this.scope(scope);
        return [{ ...scope, ...info, binding: this.selection(scope, info), candidates: candidates.filter((c) => this.possible(c.session, scope, project)) }];
      } catch {
        return [];
      }
    });
    const grants = (
      this.db
        .prepare(
          "SELECT id, task,expires,simultaneous,total,replacement,reuse,choices,pins FROM team_worker_grants WHERE run=? AND revoked IS NULL AND expires>?",
        )
        .all(run, this.now()) as unknown as Grant[]
    ).map(({ pins, ...grant }) => ({
      ...grant,
      // Whether the engine holds its choices now. After a restart it doesn't until the leader's next call has them compared again.
      active: this.leases.has(grant.id),
      retired: (JSON.parse(pins) as Pin[]).flatMap(({ id, model, retired }) => (retired ? [{ id, model, reason: retired }] : [])),
      ticked: (JSON.parse(pins) as Pin[]).flatMap(({ id, model, accepted }) => (accepted ? [{ id, model }] : [])),
    }));
    const noted = (actions: string) =>
      this.db.prepare(`SELECT action, detail FROM team_run_events WHERE run=? AND action IN (${actions}) ORDER BY seq`).all(run) as Array<{
        action: string;
        detail: string;
      }>;
    const models = noted(`'${WORKER_MODEL}'`).map(({ detail }) => {
      const { creation, provider, model, ran, same } = JSON.parse(detail);
      return { creation: String(creation), id: String(provider), model: String(model), ran: String(ran), same: same === 1 };
    });
    const said = new Map<string, Choice>();
    for (const { detail } of noted(`'${ACCEPT}','${WITHDRAW}'`)) {
      const { provider, model } = JSON.parse(detail);
      said.set(JSON.stringify([provider, model]), { id: String(provider), model: String(model) });
    }
    const accepted = [...said.values()].filter((choice) => this.accepted(run, choice));
    const requests = this.db
      .prepare(`SELECT id,task,caller,action,session,offer,state,payload,updated FROM team_worker_requests WHERE run=?
      ORDER BY (action='create' AND state IN ('assigned','quarantined','waiting','opening')) DESC,state='requested' DESC,updated DESC LIMIT 100`)
      .all(run) as unknown as Receipt[];
    return {
      run,
      project,
      tasks,
      adapters: this.deps.adapters(),
      grants,
      models,
      accepted,
      requests: requests.map(({ payload, ...row }) => ({ ...row, reason: JSON.parse(payload).reason as string | undefined })),
    };
  }

  async owner(input: WorkerOwner): Promise<WorkerView> {
    this.expire();
    // First, so that a grant or an acceptance asked for now is decided by what the run's workers are known to have run.
    this.readModels(input.run);
    if (input.action === "grant") await this.grant(input);
    if (input.action === "revoke")
      this.write(() => {
        this.db.prepare("UPDATE team_worker_grants SET revoked=? WHERE id=? AND run=? AND revoked IS NULL").run(this.now(), input.grant, input.run);
        this.leases.delete(input.grant);
        this.retry.delete(input.grant);
      });
    // The owner's acceptance, for one run, of choices whose model is confirmed only after a first turn, and its
    // withdrawal. Each is one line of the run's own history. It creates nothing and is no grant: a worker still needs
    // a delegation with that choice. Nothing is accepted for an adapter that confirms its model, for a run that has
    // ended, or for a choice a worker of this run already ran another model on.
    if (input.action === "accept-models" || input.action === "withdraw-models")
      this.write(() => {
        const run = this.db.prepare("SELECT state FROM team_runs WHERE id=?").get(input.run);
        if (!run || (run.state === "ended" && input.action === "accept-models")) return deny();
        for (const choice of input.choices) {
          if (input.action === "withdraw-models") {
            if (this.accepted(input.run, choice)) this.note(input.run, WITHDRAW, "owner", { provider: choice.id, model: choice.model });
            continue;
          }
          if (!this.deps.starts.unverified(choice.id)) return deny();
          if (this.differs(input.run, choice)) return deny("model-differs");
          if (!this.accepted(input.run, choice)) this.note(input.run, ACCEPT, "owner", { provider: choice.id, model: choice.model });
        }
      });
    if (input.action === "resolve")
      this.write(() => {
        const row = this.receipt(input.id);
        if (
          this.dispatching.has(input.id) ||
          !["requested", "quarantined", "waiting", "assigned"].includes(row.state) ||
          !this.db.prepare("SELECT 1 FROM team_worker_requests WHERE id=? AND run=?").get(input.id, input.run)
        )
          return deny();
        if (row.action === "create") this.unoccupied(row);
        else if (row.state !== "requested") return deny();
        this.transition(row.id, "released");
      });
    return this.view(input.run);
  }

  private async grant(input: WorkerPolicy) {
    const { project } = this.scope(input);
    if ((!input.choices.length && !input.reuse.length) || input.total < input.simultaneous) return deny();
    const candidates = await this.deps.claims.candidates(project);
    // An hour by itself. Longer only for the time of the run's policy, and never past its end.
    const long = input.minutes > WORKER_MINUTES.short;
    const until = long ? (this.deps.window?.(input.run) ?? null) : null;
    if (long && until === null) return deny("worker-window");
    const expires = Math.min(this.now() + input.minutes * 60000, until ?? Number.POSITIVE_INFINITY);
    const leases: Lease[] = [];
    for (const choice of input.choices) {
      this.scope(input);
      if (!this.deps.tools(choice.id) || !this.deps.adapters().some((a) => a.id === choice.id)) return deny();
      if (this.differs(input.run, choice)) return deny("model-differs");
      // An adapter that can't confirm its model is delegated with the owner's acceptance: for this choice of this
      // grant, as ticked with it, or for the run (accept-models). The adapter's own contract decides whether it is needed.
      const accepted = choice.unverifiedModel ?? (this.accepted(input.run, choice) || undefined);
      const start = await this.deps.starts.delegate(project, { ...choice, unverifiedModel: accepted }, expires);
      leases.push({ id: choice.id, model: choice.model, start });
    }
    const pins: Pin[] = leases.map(({ id, model, start }, i) => ({
      id,
      model,
      ...start.pin,
      ...(start.modelUnverified && { late: true as const }),
      ...(start.modelUnverified && input.choices[i].unverifiedModel && { accepted: true as const }),
    }));
    const id = randomUUID();
    this.write(() => {
      const current = this.scope(input);
      if (input.binding !== this.selection(input, current) || current.agent !== input.replace || this.deps.claims.settings(project).offers !== "designated")
        return deny();
      if (input.reuse.some((s) => !candidates.some((c) => c.session === s) || !this.possible(s, input, project))) return deny();
      // The policy it was measured by still stands for that long, in the transaction that writes the grant.
      if (long && (this.deps.window?.(input.run) ?? 0) < expires) return deny("worker-window");
      for (const item of leases) item.start.current();
      // What was read before the client was asked still holds in the statement that writes the grant.
      for (const pin of pins) {
        if (this.differs(input.run, pin)) return deny("model-differs");
        if (pin.late && !pin.accepted && !this.accepted(input.run, pin)) return deny("model-not-accepted");
      }
      this.db.prepare("UPDATE team_worker_grants SET revoked=? WHERE task=? AND revoked IS NULL AND expires<=?").run(this.now(), input.task, this.now());
      this.db
        .prepare(`INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,replacement,reuse,choices,simultaneous,total,created,expires,for_policy,pins)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          id,
          input.run,
          input.task,
          input.revision,
          input.designation,
          current.binding,
          input.replace,
          JSON.stringify(input.reuse),
          JSON.stringify(leases.map(({ id, model }) => ({ id, model }))),
          input.simultaneous,
          input.total,
          this.now(),
          expires,
          // Given for the policy's time, however short what was left of it made the grant: it ends with that policy.
          long ? 1 : 0,
          JSON.stringify(pins),
        );
    });
    this.leases.set(id, leases);
  }

  private transition(id: string, state: string, session?: string, offer?: string) {
    this.db
      .prepare("UPDATE team_worker_requests SET state=?, updated=?,session=coalesce(?,session),offer=coalesce(?,offer) WHERE id=?")
      .run(state, this.now(), session ?? null, offer ?? null, id);
    return this.receipt(id);
  }

  private receipt(id: string) {
    const row = this.db.prepare("SELECT * FROM team_worker_requests WHERE id=?").get(id) as unknown as Receipt | undefined;
    return row ?? deny();
  }

  private check(caller: AgentCaller, a: WorkerAction) {
    const context = this.scope(a, caller);
    const grant = this.db.prepare("SELECT * FROM team_worker_grants WHERE id=? AND revoked IS NULL AND expires>?").get(a.grant ?? "", this.now()) as unknown as
      | Grant
      | undefined;
    if (!grant || grant.binding !== context.binding) return deny("grant-expired");
    // It stands in the ledger and the engine holds nothing for it: after a restart, until its choices were compared again.
    if (!this.leases.has(grant.id)) return deny("grant-inactive");
    return { ...context, grant };
  }

  private unoccupied(row: Receipt) {
    if (!row.session) return;
    if (
      this.db
        .prepare(`SELECT 1 FROM work_claims WHERE session=? AND state='active' UNION SELECT 1 FROM work_offers
      WHERE session=? AND state IN ('held','pending') UNION SELECT 1 FROM work_reviews WHERE session=? AND state='active'`)
        .get(row.session, row.session, row.session)
    )
      return deny("worker-busy");
  }

  private async list(caller: AgentCaller, a: WorkerAction) {
    const { project } = writeTransaction(this.db, () => this.scope(a, caller));
    const g = this.db.prepare("SELECT id FROM team_worker_grants WHERE task=? AND revoked IS NULL AND expires>?").get(a.task, this.now()) as
      | { id: string }
      | undefined;
    if (!g) return { ok: true, mode: "owner", actions: ["help", "request-review"] };
    const approved = { ...a, grant: g.id };
    const { grant } = writeTransaction(this.db, () => this.check(caller, approved));
    const creations = this.db
      .prepare("SELECT * FROM team_worker_requests WHERE permission=? AND action='create' ORDER BY created")
      .all(g.id) as unknown as Receipt[];
    const sessions = [...(JSON.parse(grant.reuse) as string[]), ...creations.flatMap((r) => (r.session && r.state === "waiting" ? [r.session] : []))];
    const eligible: string[] = [];
    for (const s of sessions) {
      const made = creations.find((r) => r.session === s && r.state === "waiting");
      if ((await this.settled(g.id, made, s)) && (await this.deps.wakes.workerReady(s, project))) eligible.push(s);
      writeTransaction(this.db, () => this.check(caller, approved));
    }
    return writeTransaction(this.db, () => {
      const current = this.check(caller, approved).grant;
      // Decided here, after everything that was awaited. A worker this grant created is one while its start still
      // waits and its conversation is still the blank one made for it, by the ledger and by its adapter, as `assign`
      // asks: a terminal somebody used meanwhile is an ordinary session, and no worker of the leader's to choose.
      const reuse = new Set(JSON.parse(grant.reuse) as string[]);
      const workers = eligible.filter((s) => {
        const made = creations.find((c) => c.session === s && this.receipt(c.id).state === "waiting");
        if (!made && !reuse.has(s)) return false;
        if (made) {
          const lease = this.leases.get(g.id)?.find(same(this.choiceOf(made)));
          if (!lease || !this.fresh(g.id, made.id, s) || this.modelStop(g.id, a.run, this.choiceOf(made), lease.start)) return false;
        }
        return this.possible(s, a, project, !!made);
      });
      return {
        ok: true,
        grant: g.id,
        expires: grant.expires,
        // Each approved choice, and whether a worker can be created on it now. Where one can't, the leader names
        // another of them: the engine never puts one in another's place.
        choices: (JSON.parse(current.choices) as Choice[]).map(({ id, model }) => ({ id, model, ...this.startable(a.run, current, { id, model }) })),
        limits: this.limits(a.run, current),
        workers,
        creations: creations.map((r) => ({ ...result(r), worker: r.session && workers.includes(r.session) ? r.session : undefined })),
      };
    });
  }

  private choiceOf(creation: Pick<Receipt, "payload">): Choice {
    const made = JSON.parse(creation.payload) as { provider: string; model: string };
    return { id: made.provider, model: made.model };
  }

  async act(caller: AgentCaller, a: WorkerAction) {
    try {
      this.expire();
      await this.recover(caller, a);
      if (a.action === "list") return await this.list(caller, a);
      if (!a.request || !caller.request) return deny("missing-request");
      const session = sessionKey(caller.principal);
      const payload = JSON.stringify(a);
      const record = this.write(() => {
        this.scope(a, caller);
        const seen = this.db
          .prepare("SELECT * FROM team_worker_requests WHERE caller=? AND (request=? OR transport=?)")
          .all(session, a.request!, caller.request) as unknown as Receipt[];
        if (seen.length) {
          if (seen.length !== 1 || seen[0].payload !== payload) return deny("request-reused");
          return { prior: seen[0] };
        }
        const now = this.now();
        const count = this.db.prepare("SELECT count(*) n FROM team_worker_requests WHERE caller=? AND created>?").get(session, now - 60000) as { n: number };
        if (count.n >= 20) return deny("rate");
        const id = randomUUID();
        const help = a.action === "help" || a.action === "request-review";
        if (help && this.db.prepare("SELECT 1 FROM team_worker_requests WHERE task=? AND action=? AND state='requested'").get(a.task, a.action))
          return deny("already-requested");
        this.db
          .prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,permission,action,state,created,updated)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(
            id,
            session,
            a.request!,
            caller.request,
            payload,
            a.run,
            a.task,
            a.revision,
            a.designation,
            a.grant ?? null,
            a.action,
            help ? "requested" : "reserved",
            now,
            now,
          );
        return { id, help };
      });
      if (record.prior) return result(record.prior);
      const id = record.id;
      if (record.help) return result(this.receipt(id));
      try {
        if (a.action === "create") return await this.create(caller, a, id);
        if (a.action === "assign") return await this.assign(caller, a, id);
        if (!a.creation) return deny();
        const worker = writeTransaction(this.db, () => {
          const { grant } = this.check(caller, a);
          const r = this.receipt(a.creation!);
          if (r.permission !== grant.id || r.action !== "create") return deny();
          return r;
        });
        if (a.action === "retire" && (!worker.session || !(await this.deps.idle(worker.session)))) return deny("worker-busy");
        return this.write(() => {
          const { grant } = this.check(caller, a);
          const r = this.receipt(worker.id);
          if (r.permission !== grant.id || r.action !== "create") return deny();
          if (a.action === "cancel") {
            if (r.state === "reserved") this.transition(r.id, "cancelled");
            else if (r.state === "opening" || r.state === "waiting") this.transition(r.id, "quarantined");
            else return deny();
          } else {
            if (r.state !== "waiting" && r.state !== "assigned") return deny();
            this.unoccupied(r);
            this.transition(r.id, "released");
          }
          return result(this.transition(id, a.action === "cancel" ? "cancelled" : "released"));
        });
      } catch (error) {
        this.write(() => {
          const r = this.receipt(id);
          if (r.state === "reserved") this.transition(id, "refused");
          if (r.state === "opening") this.transition(id, "quarantined");
        });
        throw error;
      }
    } catch (error) {
      const code = error instanceof ClaimError ? error.code : "worker-unavailable";
      if (this.listed()) new AuditLog(this.db).record(caller.principal, "team-worker-" + a.action, null, "refused", code, this.now());
      return { ok: false, code };
    }
  }

  private ready(caller: AgentCaller, a: WorkerAction) {
    const c = this.check(caller, a);
    this.deps.claims.authorizeWorker(caller, c.project, a.task, a.designation);
    if (
      c.agent !== (c.grant.released === null ? c.grant.replacement : null) ||
      this.db
        .prepare(`SELECT 1 FROM work_offers WHERE task=? AND state IN ('held','pending')
      AND (maker IS NOT 'plan' OR session IS NOT ?)`)
        .get(a.task, c.agent)
    )
      return deny("reserved");
    return c;
  }

  /** Recheck the original reservation after the last other wait. The write and each native
   * handoff also synchronously recheck reachability, without yielding or changing the original worker. */
  private async confirmReplacement(caller: AgentCaller, a: WorkerAction, agent: string, id: string) {
    writeTransaction(this.db, () => {
      if (this.ready(caller, a).agent !== agent || this.receipt(id).state !== "reserved") return deny();
    });
    if (!(await this.deps.unavailable(agent))) return deny("worker-available");
  }

  private async create(caller: AgentCaller, a: WorkerAction, id: string) {
    const { project, agent, grant } = writeTransaction(this.db, () => this.ready(caller, a));
    if (agent && !(await this.deps.unavailable(agent))) return deny("worker-available");
    const choice = { id: a.provider ?? "", model: a.model ?? "" };
    if (this.differs(a.run, choice)) return deny("model-differs");
    const option = this.leases.get(grant.id)?.find(same(choice));
    // Approved and not held now (retired after a restart, or not compared again yet) is told apart from never approved:
    // the leader then names another of the grant's choices.
    if (!option) return deny((JSON.parse(grant.choices) as Choice[]).some(same(choice)) ? "choice-unavailable" : "model-not-permitted");
    const check = () => {
      if (this.ready(caller, a).agent !== agent) return deny();
      if (agent && !this.deps.unavailableNow(agent)) return deny("worker-available");
      if (!this.deps.tools(option.id)) return deny();
      // No further worker on a choice that ran another model than approved, and none on one whose model can't be
      // confirmed without one of the owner's two acceptances, each as it stands at this check (acceptance).
      const stop = this.modelStop(grant.id, a.run, choice, option.start);
      if (stop) return deny(stop);
      option.start.current();
      if (!this.deps.wakes.workerCapacity(openingWorkers(this.db, id))) return deny("resource-limit");
    };
    try {
      writeTransaction(this.db, check);
    } catch (error) {
      // The choice can't start now (its installation, its billing, the project). Nothing was reserved against either
      // bound, and the grant's other choices are as they were.
      if (error instanceof LaunchRefusal) return deny("choice-unavailable");
      throw error;
    }
    // Keep the pre-launch inventory: a same-folder or resumed conversation is never a created worker.
    const known = new Set((await this.deps.claims.candidates(project)).map((c) => c.session));
    if (agent) await this.confirmReplacement(caller, a, agent, id);
    this.write(() => {
      check();
      if (this.receipt(id).state !== "reserved") return deny();
      const count = this.limits(a.run, grant, id);
      if (count.started >= grant.total || count.open >= grant.simultaneous) return deny("worker-limit");
      for (const { key } of this.db.prepare("SELECT key FROM sessions WHERE agent=?").all(option.id)) known.add(String(key));
      this.transition(id, "opening");
    });
    const current = () =>
      writeTransaction(this.db, () => {
        check();
        if (this.receipt(id).state !== "opening") return deny();
      });
    this.dispatching.add(id);
    try {
      const key = await option.start.open("Team worker " + id.slice(0, 8), current);
      return this.write(() => {
        if (
          known.has(key) ||
          providerOf(key) !== option.id ||
          this.db
            .prepare(`SELECT 1 FROM team_worker_requests WHERE session=?
          UNION SELECT 1 FROM work_designations WHERE session=? UNION SELECT 1 FROM work_claims WHERE session=?
          UNION SELECT 1 FROM sessions WHERE key=? AND cwd IS NOT ?`)
            .get(key, key, key, key, project)
        )
          return result(this.transition(id, "quarantined"));
        let state = "quarantined";
        try {
          check();
          if (this.receipt(id).state === "opening") state = "waiting";
        } catch {
          /* Keep the receipt. Launch already happened. */
        }
        return result(this.transition(id, state, key));
      });
    } catch (error) {
      return this.write(() => result(this.transition(id, error instanceof LaunchRefusal && this.receipt(id).state === "opening" ? "refused" : "quarantined")));
    } finally {
      this.dispatching.delete(id);
    }
  }

  /** By the ledger, whatever the client: no turn of the session is on record and it has used nothing. */
  private blank(session: string): boolean {
    return !this.db.prepare("SELECT 1 FROM turn_records WHERE session = ?1 UNION ALL SELECT 1 FROM events WHERE session = ?1 LIMIT 1").get(session);
  }

  /**
   * A worker this grant created: its adapter says for itself that the session is in its reviewed folder and checked
   * in, before anything else is asked of it. The engine asks here, on the way to an offer, so a run with no page open
   * goes on (the Workbench's poll asks the same and is only one asker). A session the grant didn't create has nothing
   * to ask. Awaited: every check that follows is made again after it.
   */
  private async settled(grant: string, creation: Pick<Receipt, "payload"> | undefined, session: string): Promise<boolean> {
    if (!creation) return true;
    const made = JSON.parse(creation.payload);
    const lease = this.leases.get(grant)?.find((l) => l.id === made.provider && l.model === made.model);
    return !!lease && (await lease.start.ready(session).catch(() => false));
  }

  /**
   * Whether a worker this grant created is still the blank conversation that was made for it: nothing of it in the
   * ledger, and its own adapter says nobody used it. Read now, with nothing awaited.
   */
  private fresh(grant: string, creation: string, session: string): boolean {
    const made = JSON.parse(this.receipt(creation).payload);
    const lease = this.leases.get(grant)?.find((l) => l.id === made.provider && l.model === made.model);
    return !!lease && this.blank(session) && lease.start.untouched(session);
  }

  private async assign(caller: AgentCaller, a: WorkerAction, id: string) {
    const { grant, project, agent } = writeTransaction(this.db, () => this.ready(caller, a));
    const worker = a.worker;
    if (!worker || worker === agent) return deny();
    const creation = this.db
      .prepare("SELECT id, payload FROM team_worker_requests WHERE permission=? AND session=? AND action='create' AND state='waiting'")
      .get(grant.id, worker) as { id: string; payload: string } | undefined;
    if (!creation && !(JSON.parse(grant.reuse) as string[]).includes(worker)) return deny();
    // A worker that waits on a choice the run's history says ran another model is offered nothing either.
    if (creation && this.differs(a.run, this.choiceOf(creation))) return deny("model-differs");
    if (!(await this.settled(grant.id, creation, worker)) || !(await this.deps.wakes.workerReady(worker, project))) return deny("worker-not-ready");
    // Nor one whose model can't be confirmed, without one of the owner's acceptances as it stands now: its first task
    // is its first turn. Asked here, and again in the step that makes the offer.
    if (creation) {
      const made = this.choiceOf(creation);
      const lease = this.leases.get(grant.id)?.find(same(made));
      const stop = lease ? this.modelStop(grant.id, a.run, made, lease.start) : "worker-not-ready";
      if (stop) return deny(stop);
    }
    // A worker this run created is offered its first task only while it is still the blank conversation that was
    // made for it: one somebody used meanwhile is an ordinary session, and is the owner's to offer work to.
    if (creation && !this.fresh(grant.id, creation.id, worker)) return deny("worker-not-ready");
    writeTransaction(this.db, () => this.ready(caller, a));
    if (agent && !(await this.deps.unavailable(agent))) return deny("worker-available");
    const answer = await this.deps.claims.assignTask(
      caller,
      { designation: a.designation, task: a.task, revision: a.revision, to: worker },
      {
        confirmReplacement: agent ? () => this.confirmReplacement(caller, a, agent, id) : undefined,
        beforeOffer: () => {
          // WorkClaims holds the write lock and a savepoint covering both the release and the new designated offer.
          if (this.ready(caller, a).agent !== agent || this.receipt(id).state !== "reserved" || !this.possible(worker, a, project, !!creation)) return deny();
          if (creation) {
            const entry = this.receipt(creation.id);
            if (entry.state !== "waiting") return deny();
            const selected = JSON.parse(entry.payload);
            const option = this.leases.get(grant.id)?.find((l) => l.id === selected.provider && l.model === selected.model);
            if (!option) return deny();
            const stop = this.modelStop(grant.id, a.run, this.choiceOf(entry), option.start);
            if (stop) return deny(stop);
            option.start.current();
            // Asked again here, in the step that makes the offer: whatever was looked up since the first answer, the
            // conversation is still blank now, by the ledger and by its adapter.
            if (!this.blank(worker) || !option.start.untouched(worker)) return deny("worker-not-ready");
          }
          if (agent) {
            if (!this.deps.unavailableNow(agent)) return deny("worker-available");
            this.db.prepare("UPDATE team_worker_grants SET released=? WHERE id=?").run(this.now(), grant.id);
            this.deps.runs.setAgent(a.task, null, { grant: grant.id, designation: a.designation });
          }
          return (outcome) => {
            if (!outcome.ok || typeof outcome.offer !== "string" || outcome.existing) return deny();
            if (creation) this.transition(creation.id, "assigned", worker, outcome.offer);
            this.transition(id, "assigned", worker, outcome.offer);
          };
        },
      },
    );
    if (!answer.ok) return deny(answer.code);
    const assigned = this.receipt(id);
    if (assigned.state !== "assigned") return deny("request-reused");
    return result(assigned);
  }
}
