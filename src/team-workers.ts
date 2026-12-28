// Worker creation is a separate, short-lived desktop grant. It never authenticates a session,
// approves a claim or authorizes delivery. A native conversation remains under the owner's control.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { openingWorkers } from "./team-worker-schema.ts";
import { AuditLog } from "./messaging/audit.ts";
import { meetsTrust, sessionKey } from "./messaging/principal.ts";
import { LaunchRefusal, type NativeStarts, type WorkerStart } from "./native-start.ts";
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
  starts: Pick<NativeStarts, "delegate">;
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
  revoked: number | null;
}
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

export class TeamWorkers {
  private readonly db: Db;
  private readonly deps: Dependencies;
  private readonly now: () => number;
  private readonly leases = new Map<string, Lease[]>();
  private readonly dispatching = new Set<string>();

  constructor(db: Db, deps: Dependencies) {
    this.db = db;
    this.deps = deps;
    this.now = deps.clock ?? Date.now;
    // A process restart loses the pinned installation. Never re-dispatch or guess that a client stopped.
    if (db.prepare("SELECT 1 FROM team_worker_grants WHERE revoked IS NULL UNION ALL SELECT 1 FROM team_worker_requests WHERE state='reserved' LIMIT 1").get())
      writeTransaction(db, () => {
        db.prepare("UPDATE team_worker_grants SET revoked=? WHERE revoked IS NULL").run(this.now());
        db.prepare("UPDATE team_worker_requests SET state='cancelled',updated=? WHERE state='reserved'").run(this.now());
      });
  }

  /** Pins grant no access after expiry, even before this maintenance pass runs. */
  private expire() {
    if (!this.leases.size) return;
    const now = this.now();
    this.db.prepare("UPDATE team_worker_grants SET revoked=? WHERE revoked IS NULL AND expires<=?").run(now, now);
    const current = this.db.prepare("SELECT 1 FROM team_worker_grants WHERE id=? AND revoked IS NULL");
    for (const id of this.leases.keys()) if (!current.get(id)) this.leases.delete(id);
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
    const grants = this.db
      .prepare("SELECT id, task,expires,simultaneous,total,replacement,reuse,choices FROM team_worker_grants WHERE run=? AND revoked IS NULL AND expires>?")
      .all(run, this.now()) as unknown as Grant[];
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
      requests: requests.map(({ payload, ...row }) => ({ ...row, reason: JSON.parse(payload).reason as string | undefined })),
    };
  }

  async owner(input: WorkerOwner): Promise<WorkerView> {
    this.expire();
    if (input.action === "grant") await this.grant(input);
    if (input.action === "revoke")
      this.write(() => {
        this.db.prepare("UPDATE team_worker_grants SET revoked=? WHERE id=? AND run=? AND revoked IS NULL").run(this.now(), input.grant, input.run);
        this.leases.delete(input.grant);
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
      const start = await this.deps.starts.delegate(project, choice, expires);
      leases.push({ id: choice.id, model: choice.model, start });
    }
    const id = randomUUID();
    this.write(() => {
      const current = this.scope(input);
      if (input.binding !== this.selection(input, current) || current.agent !== input.replace || this.deps.claims.settings(project).offers !== "designated")
        return deny();
      if (input.reuse.some((s) => !candidates.some((c) => c.session === s) || !this.possible(s, input, project))) return deny();
      // The policy it was measured by still stands for that long, in the transaction that writes the grant.
      if (long && (this.deps.window?.(input.run) ?? 0) < expires) return deny("worker-window");
      for (const item of leases) item.start.current();
      this.db.prepare("UPDATE team_worker_grants SET revoked=? WHERE task=? AND revoked IS NULL AND expires<=?").run(this.now(), input.task, this.now());
      this.db
        .prepare(`INSERT INTO team_worker_grants(id,run,task,revision,leader,binding,replacement,reuse,choices,simultaneous,total,created,expires,for_policy)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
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
    if (!grant || grant.binding !== context.binding || !this.leases.has(grant.id)) return deny("grant-expired");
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
      this.check(caller, approved);
      // Decided here, after everything that was awaited. A worker this grant created is one while its start still
      // waits and its conversation is still the blank one made for it, by the ledger and by its adapter, as `assign`
      // asks: a terminal somebody used meanwhile is an ordinary session, and no worker of the leader's to choose.
      const reuse = new Set(JSON.parse(grant.reuse) as string[]);
      const workers = eligible.filter((s) => {
        const made = creations.find((c) => c.session === s && this.receipt(c.id).state === "waiting");
        if (!made && !reuse.has(s)) return false;
        if (made && !this.fresh(g.id, made.id, s)) return false;
        return this.possible(s, a, project, !!made);
      });
      return {
        ok: true,
        grant: g.id,
        expires: grant.expires,
        choices: JSON.parse(grant.choices),
        workers,
        creations: creations.map((r) => ({ ...result(r), worker: r.session && workers.includes(r.session) ? r.session : undefined })),
      };
    });
  }

  async act(caller: AgentCaller, a: WorkerAction) {
    try {
      this.expire();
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
    const option = this.leases.get(grant.id)?.find((l) => l.id === a.provider && l.model === a.model);
    if (!option) return deny("model-not-permitted");
    const check = () => {
      if (this.ready(caller, a).agent !== agent) return deny();
      if (agent && !this.deps.unavailableNow(agent)) return deny("worker-available");
      if (!this.deps.tools(option.id)) return deny();
      option.start.current();
      if (!this.deps.wakes.workerCapacity(openingWorkers(this.db, id))) return deny("resource-limit");
    };
    writeTransaction(this.db, check);
    // Keep the pre-launch inventory: a same-folder or resumed conversation is never a created worker.
    const known = new Set((await this.deps.claims.candidates(project)).map((c) => c.session));
    if (agent) await this.confirmReplacement(caller, a, agent, id);
    this.write(() => {
      check();
      if (this.receipt(id).state !== "reserved") return deny();
      const count = this.db
        .prepare(`SELECT count(*) total,count(*) FILTER(WHERE state IN ${open}) active
        FROM team_worker_requests WHERE run=? AND action='create' AND state NOT IN ('refused','cancelled','reserved') AND id<>?`)
        .get(a.run, id) as { total: number; active: number };
      if (count.total >= grant.total || count.active >= grant.simultaneous) return deny("worker-limit");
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
    if (!(await this.settled(grant.id, creation, worker)) || !(await this.deps.wakes.workerReady(worker, project))) return deny("worker-not-ready");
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
