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
import { REVIEWER_ROUND } from "./team-review-history.ts";
import type { TeamWakes } from "./team-wakes.ts";
import {
  type ReviewerRound,
  type SessionAction,
  WORKER_MINUTES,
  type WorkerAction,
  type WorkerOwner,
  type WorkerPolicy,
  type WorkerView,
} from "./team-worker-api.ts";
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
  /** 1 where the owner let it go on with the leader the run's own policy names (`passing`). */
  continues: number;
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
/** The run's history, once for each delegation that went on with the leader the run's own policy named. */
const PASSED = "worker-grant-passed";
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
/** What a receipt's own request says it resumes: a creation's id for a leader's request, a session for the engine's. Null for anything else. */
const resumed = (r: Pick<Receipt, "payload">): string | null => (JSON.parse(r.payload) as { resumes?: string }).resumes ?? null;
const result = (r: Receipt) => ({ ok: r.state !== "refused", id: r.id, state: r.state, offer: r.offer });
const open = "('reserved','opening','waiting','assigned','quarantined')";
/**
 * Whose request the engine's own resume of a reviewer is written under (reviewerRound). No session's key: a session's
 * has a colon, so no agent's request is ever read as the engine's, and the engine's as no agent's.
 */
const ENGINE = "engine";
/** How often a reviewer's resume that its client refused before it was reached is asked for again in one round. */
const ROUND_TRIES = 3;
/**
 * A row that made a session, told from one that took a session up again (docs/team-headless-sessions.md). Both are
 * `create`: a resume starts a client as a creation does, so the same statements count it, cancel it at a restart and
 * hold it when it is uncertain. It carries no session of its own.
 */
const MADE = "json_extract(payload,'$.resumes') IS NULL";
const providerOf = (s: string) => s.split(":")[0];
type Lease = { id: string; model: string; start: WorkerStart };
type Headless = NonNullable<WorkerStart["headless"]>;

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
  /** Whether the owner let it go on with the leader the run's own policy names. */
  continues: boolean;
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
      "SELECT id, task, leader, expires, simultaneous, total, reuse, choices, pins, continues FROM team_worker_grants WHERE run=? AND revoked IS NULL AND expires>? ORDER BY expires, id",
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
      continues: g.continues === 1,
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
  /** Sessions whose adapter is being told that they were ended (end-session) and hasn't answered: none is taken up meanwhile. */
  private readonly ending = new Set<string>();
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
    // Also what a worker's records name by now and the history doesn't say yet: a record that came while something
    // was awaited counts in the check that follows the wait, whichever step is the one to write it down (readModels).
    return (
      modelDiffers(this.db, run, choice) ||
      this.unreadModels(run).some((read) => same(choice)(read.choice) && !this.deps.starts.sameModel(choice.id, choice.model, read.ran))
    );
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
   *
   * It is written in a step of its own, before the step that decides: a record that came while a client was awaited
   * is on record whether or not the act it came in the way of is then refused. So this is called on the way into an
   * act and again after everything an act awaits.
   */
  private readModels(run: string) {
    if (!this.unreadModels(run).length) return;
    this.write(() => {
      for (const { creation, choice, ran } of this.unreadModels(run))
        this.note(run, WORKER_MODEL, "engine", {
          creation,
          provider: choice.id,
          model: choice.model,
          ran,
          same: this.deps.starts.sameModel(choice.id, choice.model, ran) ? 1 : 0,
        });
    });
  }

  /** What the run's created workers' records name by now that its history doesn't say yet. A read. */
  private unreadModels(run: string): Array<{ creation: string; choice: Choice; ran: string }> {
    return this.db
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
      // An adapter that confirms the model at another time than it did when the owner reviewed the choice is another
      // contract: under the old one nothing would read the model a worker ran, or the owner's acceptance was never
      // asked. The owner reviews the choice again.
      if (this.deps.starts.unverified(pin.id) !== !!pin.late) {
        found.push({ pin, retired: "changed" });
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
      // One that was handed on meanwhile is its new leader's: that one's own first call has it compared.
      if (!row || row.leader !== grant.leader) return;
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

  /** What a grant is bound to under this designation now, or null where it couldn't be used under it now. */
  private boundTo(grant: Grant, designation: string): string | null {
    try {
      return this.scope({ run: grant.run, task: grant.task, revision: grant.revision, designation }).binding;
    } catch (error) {
      if (error instanceof ClaimError) return null;
      throw error;
    }
  }

  /**
   * The run is about to be handed to another session under its own policy (TeamAutonomy.failover), in the transaction
   * this is called in: each delegation the owner let go on, and that its leader could use now, is marked for that
   * change. Every other one ends with the leader, by the ledger's own rule for any change of leader. Nothing stays
   * marked: the transaction commits with `passed`, or not at all.
   */
  passing(run: string, revision: number) {
    const grants = this.db
      .prepare("SELECT * FROM team_worker_grants WHERE run=? AND continues=1 AND revoked IS NULL AND expires>?")
      .all(run, this.now()) as unknown as Grant[];
    for (const grant of grants)
      if (this.boundTo(grant, grant.leader) === grant.binding) this.db.prepare("UPDATE team_worker_grants SET passing=? WHERE id=?").run(revision, grant.id);
  }

  /**
   * The same transaction, once the run is led under `designation`: the marked delegations are its leader's now, with
   * everything else of them as the owner wrote it. One that couldn't be used under it ends instead. The engine holds
   * nothing for a delegation that was handed on, as after a restart: its new leader's first call has each choice
   * compared again with what the owner reviewed (recover).
   */
  passed(run: string, designation: string) {
    const grants = this.db.prepare("SELECT * FROM team_worker_grants WHERE run=? AND passing IS NOT NULL AND revoked IS NULL").all(run) as unknown as Grant[];
    for (const grant of grants) {
      const binding = this.boundTo(grant, designation);
      if (binding === null) this.db.prepare("UPDATE team_worker_grants SET revoked=?, passing=NULL WHERE id=?").run(this.now(), grant.id);
      else {
        this.db.prepare("UPDATE team_worker_grants SET leader=?, binding=?, passing=NULL WHERE id=?").run(designation, binding, grant.id);
        this.note(run, PASSED, "engine", { grant: grant.id, task: grant.task, from: grant.leader, to: designation });
      }
      this.leases.delete(grant.id);
      this.retry.delete(grant.id);
    }
  }

  /** Whether any delegation stands now, by the ledger: a leader is offered its requests for headless sessions only then. */
  delegated(): boolean {
    return !!this.db.prepare("SELECT 1 FROM team_worker_grants WHERE revoked IS NULL AND expires>? LIMIT 1").get(this.now());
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
          "SELECT id, task,expires,simultaneous,total,replacement,reuse,choices,pins,continues FROM team_worker_grants WHERE run=? AND revoked IS NULL AND expires>?",
        )
        .all(run, this.now()) as unknown as Grant[]
    ).map(({ pins, continues, ...grant }) => ({
      ...grant,
      continues: continues === 1,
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
      requests: requests.map(({ payload, ...row }) => {
        const asked = JSON.parse(payload) as { reason?: string; headless?: true; resumes?: string; engine?: true };
        return {
          ...row,
          reason: asked.reason,
          // A headless session's start, and a resume: of which creation, or, for the engine's own, of which reviewer's session.
          ...(asked.headless && { headless: true as const }),
          ...(asked.resumes && { resumes: asked.resumes, by: asked.engine ? ("engine" as const) : ("run-leader" as const) }),
        };
      }),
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
        if (row.action === "create") {
          // A session's creation isn't released while a resume of it has not come back from its client: that one
          // answers first, also where it was cancelled or its delegation ended meanwhile (unsettled). One that is
          // held as uncertain and has settled is the owner's to release like this one, in either order.
          if (row.session && this.unsettled(row.session)) return deny();
          this.unoccupied(row);
        } else if (row.state !== "requested") return deny();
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
      // After each wait (the sessions listed, the client asked for the choice before), so a refusal has it on record.
      this.readModels(input.run);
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
    this.readModels(input.run);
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
        .prepare(`INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,replacement,reuse,choices,simultaneous,total,created,expires,for_policy,pins,continues)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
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
          input.continues ? 1 : 0,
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
      .prepare(`SELECT * FROM team_worker_requests WHERE permission=? AND action='create' AND ${MADE} ORDER BY created`)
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
        // `headless`: its adapter declares headless sessions, so the leader's request for one on this choice isn't refused for that.
        choices: (JSON.parse(current.choices) as Choice[]).map(({ id, model }) => ({
          id,
          model,
          ...this.startable(a.run, current, { id, model }),
          ...(this.leases.get(g.id)?.find(same({ id, model }))?.start.headless && { headless: true }),
        })),
        limits: this.limits(a.run, current),
        workers,
        creations: creations.map((r) => ({
          ...result(r),
          worker: r.session && workers.includes(r.session) ? r.session : undefined,
          ...((JSON.parse(r.payload) as SessionAction).headless && { headless: true }),
        })),
      };
    });
  }

  private choiceOf(creation: Pick<Receipt, "payload">): Choice {
    const made = JSON.parse(creation.payload) as { provider: string; model: string };
    return { id: made.provider, model: made.model };
  }

  async act(caller: AgentCaller, a: SessionAction) {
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
      if (record.prior) return this.answer(record.prior);
      const id = record.id;
      if (record.help) return result(this.receipt(id));
      try {
        if (a.action === "create") return a.resumes ? await this.again(caller, a, id) : await this.create(caller, a, id);
        if (a.action === "assign") return await this.assign(caller, a, id);
        if (!a.creation) return deny();
        const worker = writeTransaction(this.db, () => {
          const { grant } = this.check(caller, a);
          // Ending a headless session is asked for one: an ordinary worker is retired as before, by its own request.
          if (a.headless) return this.headlessOf(grant, a.creation);
          const r = this.receipt(a.creation!);
          if (r.permission !== grant.id || r.action !== "create") return deny();
          return r;
        });
        if (a.action === "retire" && (!worker.session || !(await this.deps.idle(worker.session)))) return deny("worker-busy");
        const ended = this.write(() => {
          const { grant } = this.check(caller, a);
          const r = this.receipt(worker.id);
          if (r.permission !== grant.id || r.action !== "create") return deny();
          if (a.action === "cancel") {
            if (r.state === "reserved") this.transition(r.id, "cancelled");
            else if (r.state === "opening" || r.state === "waiting") this.transition(r.id, "quarantined");
            else return deny();
          } else {
            if (r.state !== "waiting" && r.state !== "assigned") return deny(a.headless ? "session-ended" : undefined);
            // Read here, in the write that releases it: no session is ended from under a resume that is on its way to
            // its client, or that the owner still has to look at (resumeOf).
            this.taken(r.session);
            this.unoccupied(r);
            this.transition(r.id, "released");
          }
          return result(this.transition(id, a.action === "cancel" ? "cancelled" : "released"));
        });
        // Its place is given back by now, whatever its client answers: an adapter that keeps something going for a
        // session between deliveries is told to stop it. The conversation itself stays the owner's. Until its client
        // has answered that, the engine takes the session up for nobody (reviewerRound): one adapter call for it at a time.
        const told = a.headless && a.action === "retire" && worker.session ? this.leases.get(worker.permission ?? "")?.find(same(this.choiceOf(worker))) : null;
        if (told?.start.headless && worker.session) {
          this.ending.add(worker.session);
          try {
            await told.start.headless.end(worker.session);
          } catch {
            /* Best effort: its place is given back whatever its client answers. */
          } finally {
            this.ending.delete(worker.session);
          }
        }
        return ended;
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

  private async create(caller: AgentCaller, a: SessionAction, id: string) {
    const { project, agent, grant } = writeTransaction(this.db, () => this.ready(caller, a));
    if (agent && !(await this.deps.unavailable(agent))) return deny("worker-available");
    const choice = { id: a.provider ?? "", model: a.model ?? "" };
    if (this.differs(a.run, choice)) return deny("model-differs");
    const option = this.leases.get(grant.id)?.find(same(choice));
    // Approved and not held now (retired after a restart, or not compared again yet) is told apart from never approved:
    // the leader then names another of the grant's choices.
    if (!option) return deny((JSON.parse(grant.choices) as Choice[]).some(same(choice)) ? "choice-unavailable" : "model-not-permitted");
    // A headless session is the same creation through the same reviewed start, opened with nobody at it. Only an
    // adapter that declares such sessions has them: nothing was reserved against either bound for one that doesn't.
    const headless = a.headless ? option.start.headless : null;
    if (a.headless && !headless) return deny("headless-unsupported");
    const check = () => {
      if (this.ready(caller, a).agent !== agent) return deny();
      if (agent && !this.deps.unavailableNow(agent)) return deny("worker-available");
      if (!this.deps.tools(option.id)) return deny();
      if (a.headless && !option.start.headless) return deny("headless-unsupported");
      // No further worker on a choice that ran another model than approved, and none on one whose model can't be
      // confirmed without one of the owner's two acceptances, each as it stands at this check (acceptance).
      const stop = this.modelStop(grant.id, a.run, choice, option.start);
      if (stop) return deny(stop);
      option.start.current();
      if (!this.deps.wakes.workerCapacity(openingWorkers(this.db, id))) return deny("resource-limit");
    };
    // What the workers' records name by now goes into the history before each step that decides, after every wait.
    this.readModels(a.run);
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
    this.readModels(a.run);
    this.write(() => {
      check();
      if (this.receipt(id).state !== "reserved") return deny();
      const count = this.limits(a.run, grant, id);
      if (count.started >= grant.total || count.open >= grant.simultaneous) return deny("worker-limit");
      for (const { key } of this.db.prepare("SELECT key FROM sessions WHERE agent=?").all(option.id)) known.add(String(key));
      this.transition(id, "opening");
    });
    const current = () => {
      this.readModels(a.run);
      writeTransaction(this.db, () => {
        check();
        if (this.receipt(id).state !== "opening") return deny();
      });
    };
    this.dispatching.add(id);
    try {
      const key = await (headless ?? option.start).open("Team worker " + id.slice(0, 8), current);
      this.readModels(a.run);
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

  // ---- headless sessions (docs/team-headless-sessions.md) ----

  /**
   * Whether a resume was made: its client took the conversation up again, and nothing about that was ever uncertain.
   * It holds no place of its own afterwards, so it is kept as `released`. One the owner released after it was held as
   * uncertain is `released` too, and was not made.
   */
  private wasResumed(r: Receipt): boolean {
    return (
      r.state === "released" && resumed(r) !== null && !this.db.prepare("SELECT 1 FROM team_worker_history WHERE request=? AND state='quarantined'").get(r.id)
    );
  }

  /** A receipt as its caller is answered: a resume that was made says so. */
  private answer(r: Receipt) {
    return this.wasResumed(r) ? { ...result(r), state: "resumed" } : result(r);
  }

  /**
   * A resume of this session that is on its way to its client (`opening`) or held as uncertain until the owner has
   * looked (`quarantined`), other than `except`: one on its way first. Read from the ledger, so it holds across
   * request ids, across the leader's requests and the engine's own, and across a restart. A leader's resume names the
   * session by its creation, the engine's by the session itself.
   *
   * One resume of a session at a time: while there is one, no other is started, and the session's creation is not
   * released from under it. Each of those asks this inside the write that decides.
   */
  private resumeOf(session: string, except = ""): Pick<Receipt, "id" | "state"> | undefined {
    return this.resumesOf(session, except)[0];
  }

  /** Every such resume of the session, one on its way first. */
  private resumesOf(session: string, except = ""): Array<Pick<Receipt, "id" | "state">> {
    return this.db
      .prepare(`SELECT q.id, q.state FROM team_worker_requests q WHERE q.action='create' AND q.state IN ('opening','quarantined') AND q.id<>?
        AND (json_extract(q.payload,'$.resumes')=? OR json_extract(q.payload,'$.resumes') IN
          (SELECT c.id FROM team_worker_requests c WHERE c.action='create' AND c.session=?))
        ORDER BY q.state='opening' DESC`)
      .all(except, session, session) as Array<Pick<Receipt, "id" | "state">>;
  }

  /**
   * Whether a resume of this session has not come back from its client. `opening` says so by the ledger. One that
   * this engine is still dispatching says so whatever the ledger has made of it since: the leader's cancel of the
   * resume, or the end of its delegation, holds it as uncertain (`quarantined`) while its client is still being
   * reached. Until the adapter's call has settled, the owner releases neither the resume (`dispatching`, by its own
   * id) nor the session's creation (here).
   */
  private unsettled(session: string): boolean {
    return this.resumesOf(session).some((r) => r.state === "opening" || this.dispatching.has(r.id));
  }

  /** Why nothing is resumed or released while `resumeOf` finds one: it is under way, or the owner has to look first. */
  private taken(session: string | null, except = "") {
    const other = session ? this.resumeOf(session, except) : undefined;
    if (other) return deny(other.state === "opening" ? "session-resuming" : "session-held");
  }

  /** A headless session this grant started, by its creation's id: what a resume and an end are asked for. Nothing else is one. */
  private headlessOf(grant: Grant, creation?: string): Receipt {
    const r = this.receipt(creation ?? "");
    if (r.permission !== grant.id || r.action !== "create" || resumed(r) !== null) return deny();
    if (!(JSON.parse(r.payload) as SessionAction).headless) return deny("not-headless");
    return r;
  }

  /**
   * A leader's request to take one of its headless sessions up again: the session this grant started, by the same
   * reviewed start, with nothing new made. A resume starts a client, so it is a start by every count: it needs the
   * grant that started the session to stand and be held, counts one against the grant's total, and is refused where
   * the choice's installation, billing connection or model no longer are what the owner reviewed. It needs no place
   * among those at once: its session holds one already. Everything is read again in the write that reserves it and
   * right before the client is reached.
   */
  private async again(caller: AgentCaller, a: SessionAction, id: string) {
    const read = () => {
      const c = this.check(caller, a);
      this.deps.claims.checkDesignation(caller, c.project, a.designation, "offer");
      const made = this.headlessOf(c.grant, a.resumes);
      if (made.state === "quarantined") return deny("session-held");
      if ((made.state !== "waiting" && made.state !== "assigned") || !made.session) return deny("session-ended");
      // Another resume of it, under whichever request id and by whoever asked, is on its way or waits for the owner.
      this.taken(made.session, id);
      const choice = this.choiceOf(made);
      const option = this.leases.get(c.grant.id)?.find(same(choice));
      if (!option) return deny("choice-unavailable");
      const headless = option.start.headless;
      if (!headless) return deny("headless-unsupported");
      const stop = this.modelStop(c.grant.id, a.run, choice, option.start);
      if (stop) return deny(stop);
      if (!this.deps.tools(option.id)) return deny();
      try {
        option.start.current();
      } catch (error) {
        if (error instanceof LaunchRefusal) return deny("choice-unavailable");
        throw error;
      }
      // Its adapter's own word that the conversation is still there to take up: one that is gone is never made anew here.
      if (!headless.resumable(made.session)) return deny("session-gone");
      if (!this.deps.unavailableNow(made.session)) return deny("session-open");
      if (!this.deps.wakes.workerCapacity(openingWorkers(this.db, id))) return deny("resource-limit");
      return { grant: c.grant, session: made.session, headless };
    };
    const { session, headless } = writeTransaction(this.db, read);
    this.write(() => {
      const { grant } = read();
      if (this.receipt(id).state !== "reserved") return deny();
      if (this.limits(a.run, grant, id).started >= grant.total) return deny("worker-limit");
      this.transition(id, "opening");
    });
    const current = () =>
      writeTransaction(this.db, () => {
        read();
        if (this.receipt(id).state !== "opening") return deny();
      });
    this.dispatching.add(id);
    try {
      await headless.resume(session, current);
      // Held as uncertain where its grant ended while its client was being reached: storage did that, and it stays so.
      return this.write(() => this.answer(this.receipt(id).state === "opening" ? this.transition(id, "released") : this.receipt(id)));
    } catch (error) {
      return this.write(() => result(this.transition(id, error instanceof LaunchRefusal && this.receipt(id).state === "opening" ? "refused" : "quarantined")));
    } finally {
      this.dispatching.delete(id);
    }
  }

  /** What became of a reviewer between two rounds, in the run's own history. A reason it couldn't be resumed for is written once. */
  private roundNote(at: { run: string; task: string; session: string; proposal: string }, outcome: "resumed" | "not-resumed", more: Record<string, string>) {
    if (
      outcome === "not-resumed" &&
      this.db
        .prepare(`SELECT 1 FROM team_run_events WHERE run=? AND action='${REVIEWER_ROUND}' AND json_extract(detail,'$.outcome')='not-resumed'
        AND json_extract(detail,'$.proposal') IS ? AND json_extract(detail,'$.session') IS ? AND json_extract(detail,'$.reason') IS ? LIMIT 1`)
        .get(at.run, at.proposal, at.session, more.reason ?? null)
    )
      return false;
    this.note(at.run, REVIEWER_ROUND, "engine", { task: at.task, proposal: at.proposal, session: at.session, outcome, ...more });
    return true;
  }

  /**
   * The engine's part of "the same reviewer session across rounds": a proposal waits for the reviewer its task names,
   * that session is gone, and it is one of an adapter's headless sessions that can be taken up again. Then it is,
   * under the delegation that stands for the reviewed task, instead of anybody being named in its place. No caller:
   * the pass that found the need asks (TeamAutonomy), and `still` is its own reading of that need, asked inside the
   * write that decides and again right before the client is reached.
   *
   * It is a start like any other under that delegation: the grant must stand and be held (after a restart only once
   * the leader's call had it compared: nothing is compared from a timer), one of its choices must be of the session's
   * own adapter and as the owner reviewed it, and it counts against both of the grant's bounds, among those at once
   * only while its client is being reached. It names nobody, gives no role and takes no turn: the session is the one
   * the task named already, and what is delivered to it afterwards is decided as every delivery is.
   *
   * One resume for a round (a proposal and a session), whatever happens to it: its receipt is found again by the
   * round's own id, also after a restart, and a second is never started. Only one its client refused before it was
   * reached is asked for again, ROUND_TRIES times at most. `off`: the task never had a delegation in this run, so
   * nothing of this applies and nothing is written. Why a reviewer wasn't resumed is written into the run's history
   * once, and answered each time: what follows is what happened before this existed.
   */
  async reviewerRound(at: { run: string; task: string; session: string; proposal: string }, still: () => boolean): Promise<ReviewerRound> {
    if (!this.db.prepare("SELECT 1 FROM team_worker_grants WHERE run=? AND task=? LIMIT 1").get(at.run, at.task)) return { outcome: "off" };
    this.expire();
    const round = "reviewer-round-" + hash([at.proposal, at.session]).slice(0, 40);
    const no = (reason: string) => ({ outcome: "not-resumed" as const, reason });
    // `mine`: the receipt this very resume was reserved under, when it is read again on the way to its client.
    const read = (mine?: string): ReviewerRound | { grant: Grant; lease: Lease; headless: Headless; tries: number } => {
      if (!still()) return { outcome: "changed" };
      const before = this.db
        .prepare("SELECT * FROM team_worker_requests WHERE caller=? AND run=? AND request LIKE ? ORDER BY created, request")
        .all(ENGINE, at.run, round + "-%") as unknown as Receipt[];
      for (const prior of before) {
        if (prior.id === mine || prior.state === "refused") continue;
        if (prior.state === "reserved" || prior.state === "opening") return { outcome: "changed" };
        return no(this.wasResumed(prior) ? "already-resumed" : prior.state === "cancelled" ? "start-cancelled" : "start-uncertain");
      }
      // The same for any other resume of this session: another round's, or a leader's own request for it (resumeOf).
      // One on its way answers first. One held as uncertain is the owner's to look at before the client is started again.
      const other = this.resumeOf(at.session, mine);
      if (other) return other.state === "opening" ? { outcome: "changed" } : no("start-uncertain");
      const tries = before.filter((prior) => prior.id !== mine && prior.state === "refused").length;
      if (tries >= ROUND_TRIES) return no("start-refused");
      const grant = this.db
        .prepare("SELECT * FROM team_worker_grants WHERE run=? AND task=? AND revoked IS NULL AND expires>?")
        .get(at.run, at.task, this.now()) as unknown as Grant | undefined;
      if (!grant) return no("grant-ended");
      let info: ReturnType<TeamWorkers["scope"]>;
      try {
        info = this.scope({ run: grant.run, task: grant.task, revision: grant.revision, designation: grant.leader });
      } catch {
        return no("run-not-ready");
      }
      if (info.binding !== grant.binding) return no("grant-ended");
      if (info.reviewer !== at.session) return { outcome: "changed" };
      // It stands in the ledger and the engine holds nothing for it: after a restart, until the leader's next call.
      const held = this.leases.get(grant.id);
      if (!held) return no("grant-inactive");
      // There now: nothing to take up again. Or its client is still being told that a leader ended it: that answers first.
      if (!this.deps.unavailableNow(at.session) || this.ending.has(at.session)) return { outcome: "changed" };
      // Only a choice of the session's own adapter can take it up, and only as the owner reviewed that choice.
      const fitting = held.filter((lease) => lease.id === providerOf(at.session));
      let reason = fitting.length ? "no-capability" : "choice-unavailable";
      for (const lease of fitting) {
        const headless = lease.start.headless;
        if (!headless) continue;
        const stop = this.modelStop(grant.id, at.run, lease, lease.start);
        if (stop) {
          reason = stop;
          continue;
        }
        try {
          if (!this.deps.tools(lease.id)) throw new LaunchRefusal("The adapter's tools are not offered.");
          lease.start.current();
        } catch {
          reason = "choice-unavailable";
          continue;
        }
        // Its adapter's own word that the conversation is one of its headless ones and still there.
        if (!headless.resumable(at.session)) {
          reason = "gone";
          continue;
        }
        return { grant, lease, headless, tries };
      }
      return no(reason);
    };
    askFirst(this.db);
    let wrote = false;
    const begun = writeTransaction(this.db, () => {
      const found = read();
      const refused = (answer: ReviewerRound) => {
        if (answer.outcome === "not-resumed") wrote = this.roundNote(at, "not-resumed", { reason: answer.reason });
        return answer;
      };
      if ("outcome" in found) return refused(found);
      const count = this.limits(at.run, found.grant);
      if (count.started >= found.grant.total || count.open >= found.grant.simultaneous) return refused(no("worker-limit"));
      if (!this.deps.wakes.workerCapacity(openingWorkers(this.db))) return refused(no("resource-limit"));
      const id = randomUUID();
      const now = this.now();
      const request = `${round}-${found.tries + 1}`;
      const asked = {
        action: "create",
        run: at.run,
        task: at.task,
        revision: found.grant.revision,
        designation: found.grant.leader,
        grant: found.grant.id,
        provider: found.lease.id,
        model: found.lease.model,
        resumes: at.session,
        proposal: at.proposal,
        engine: true,
      };
      this.db
        .prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,permission,action,state,created,updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,'create','reserved',?,?)`)
        .run(
          id,
          ENGINE,
          request,
          "engine:" + request,
          JSON.stringify(asked),
          at.run,
          at.task,
          found.grant.revision,
          found.grant.leader,
          found.grant.id,
          now,
          now,
        );
      // Through the same step as every creation, so storage's own refusal of a choice that ran another model applies.
      this.transition(id, "opening");
      wrote = true;
      return { id, headless: found.headless };
    });
    if (wrote) this.deps.onChange();
    if ("outcome" in begun) return begun;
    const { id, headless } = begun;
    const current = () =>
      writeTransaction(this.db, () => {
        const now = read(id);
        if ("outcome" in now || this.receipt(id).state !== "opening") return deny();
      });
    this.dispatching.add(id);
    let failed: unknown = null;
    try {
      await headless.resume(at.session, current);
    } catch (error) {
      failed = error ?? true;
    } finally {
      this.dispatching.delete(id);
    }
    return this.write(() => {
      const state = this.receipt(id).state;
      if (!failed && state === "opening") {
        this.transition(id, "released");
        this.roundNote(at, "resumed", { request: id });
        return { outcome: "resumed" } as const;
      }
      // Refused before its client was reached: nothing was started. Anything else may have been, and holds its place
      // until the owner has looked, as an uncertain creation does.
      const definite = failed instanceof LaunchRefusal && state === "opening";
      if (state === "opening") this.transition(id, definite ? "refused" : "quarantined");
      const answer = no(definite ? "start-refused" : "start-uncertain");
      this.roundNote(at, "not-resumed", { reason: answer.reason, request: id });
      return answer;
    });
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
    this.readModels(a.run);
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
    this.readModels(a.run);
    const offered = this.deps.claims.assignTask(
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
    // The step that makes the offer reads the records itself (differs) and writes nothing of them inside the offer's
    // own transaction, which a refusal undoes. What it read is written down here, whatever it answered.
    const answer = await offered.finally(() => this.readModels(a.run));
    if (!answer.ok) return deny(answer.code);
    const assigned = this.receipt(id);
    if (assigned.state !== "assigned") return deny("request-reused");
    return result(assigned);
  }
}
