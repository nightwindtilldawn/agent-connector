// Team: the engine stops at any one of its writes, or an agent's client closes at any step, and the run still goes on
// (docs/adr/0007-team-coordination-loop.md). One short run is played on the rehearsal's harness: a goal, a plan of two
// tasks where the second waits for the first, a review that asks for changes, and a blocker the leader answers.
//
// The engine ends as a process does: at a commit, the ledger keeps what was committed, and nothing the old engine
// still does reaches the ledger or an agent. `before`: it ended right before that commit, with everything outside
// the ledger already done.
import "./homes.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { mock } from "node:test";
import { WorkspaceSnapshots } from "../../src/workspace-snapshots.ts";
import { AgentGone, type Arrival, type Script, type TurnContext } from "./agents.ts";
import { type Harness, rehearse } from "./harness.ts";
import { leader, reviewer, worker } from "./scripts.ts";
import { setUpTeam, shown, type Team, teamPlan } from "./team.ts";

class Stopped extends Error {
  constructor() {
    super("The engine has stopped.");
  }
}

/** Ends the engine at one of its ledger's commits, counted from arm(). */
class Commits {
  count = 0;
  /** Deliveries handed to an agent since the last commit, by the commit that came next. */
  readonly sentBefore = new Set<number>();
  /** What wrote each commit: its first statement. */
  wrote: string[] = [];
  dead = false;
  /** Says how the ledger stands as committed, for each commit: read by a connection of its own. */
  probe: (() => string) | null = null;
  /** What `probe` said right after each commit, by its number. */
  readonly states: string[] = [];
  /** What of the old engine would still call by itself, such as a timer's: nobody hears it any more. */
  gone = () => {};
  private db: DatabaseSync | undefined;
  private at = Number.POSITIVE_INFINITY;
  private before = false;
  private last = 0;
  private sent = false;
  private said = "";
  private readonly of = new WeakMap<StatementSync, DatabaseSync>();
  private readonly undo: Array<() => void> = [];
  private changes: () => number = () => 0;

  constructor() {
    const me = this;
    const { exec, prepare } = DatabaseSync.prototype;
    const { run, get, all } = StatementSync.prototype;
    this.changes = () => Number(Reflect.apply(get, prepare.call(this.db!, "SELECT total_changes() AS n"), []).n);
    DatabaseSync.prototype.exec = function (sql) {
      if (this !== me.db) return exec.call(this, sql);
      me.alive();
      const [inside, ends] = [this.isTransaction, /^\s*(COMMIT|END|RELEASE)/i.test(sql)];
      if (inside && ends && !/^\s*RELEASE/i.test(sql) && me.changes() !== me.last && me.isNext() && me.before) {
        exec.call(this, "ROLLBACK");
        me.die();
      }
      exec.call(this, sql);
      if (/^\s*ROLLBACK(?!\s+TO)/i.test(sql)) me.last = me.changes();
      else me.committed(sql);
    };
    DatabaseSync.prototype.prepare = function (sql) {
      if (this === me.db) me.alive();
      const statement = prepare.call(this, sql);
      me.of.set(statement, this);
      return statement;
    };
    const wrapped = <A extends unknown[], R>(real: (...args: A) => R) =>
      function (this: StatementSync, ...args: A): R {
        const db = me.of.get(this);
        if (!db || db !== me.db) return real.apply(this, args);
        me.alive();
        const writes = !/^\s*(SELECT|PRAGMA)/i.test(this.sourceSQL);
        if (!writes) return real.apply(this, args);
        if (!db.isTransaction && me.isNext() && me.before) {
          exec.call(db, "BEGIN");
          try {
            const answer = real.apply(this, args);
            if (me.changes() === me.last) {
              exec.call(db, "COMMIT");
              return answer;
            }
          } catch (error) {
            exec.call(db, "ROLLBACK");
            throw error;
          }
          exec.call(db, "ROLLBACK");
          me.die();
        }
        const answer = real.apply(this, args);
        me.committed(this.sourceSQL);
        return answer;
      };
    StatementSync.prototype.run = wrapped(run) as typeof run;
    StatementSync.prototype.get = wrapped(get) as typeof get;
    StatementSync.prototype.all = wrapped(all) as typeof all;
    this.undo.push(() => {
      Object.assign(DatabaseSync.prototype, { exec, prepare });
      Object.assign(StatementSync.prototype, { run, get, all });
    });
  }

  /** Counts from now on what this ledger commits, and ends its engine at the `at`th, right after it or right before. */
  arm(db: DatabaseSync | undefined, at = Number.POSITIVE_INFINITY, before = false) {
    Object.assign(this, { db, at, before, count: 0 });
    if (db) this.last = this.changes();
  }
  handed() {
    this.sent = true;
  }
  /** Ends the engine where it is: whatever it does next, it does nothing. */
  end() {
    this.dead = true;
    this.gone();
  }
  close() {
    for (const undo of this.undo) undo();
  }
  private isNext = () => this.count + 1 === this.at;
  private alive() {
    if (this.dead) throw new Stopped();
  }
  private die(): never {
    this.dead = true;
    this.gone();
    throw new Stopped();
  }
  private committed(sql: string) {
    if (!this.said && !/^\s*(BEGIN|SAVEPOINT|RELEASE|COMMIT)/i.test(sql)) this.said = sql.replace(/\s+/g, " ").trim().slice(0, 60);
    if (this.db!.isTransaction) return;
    const now = this.changes();
    if (now === this.last) return;
    this.last = now;
    this.count++;
    this.wrote[this.count] = this.said;
    if (this.probe) this.states[this.count] = this.probe();
    this.said = "";
    if (this.sent) this.sentBefore.add(this.count);
    this.sent = false;
    if (this.count === this.at) this.die();
  }
}

/** The snapshot store without git, which starts a process for each look: the same answers about this small folder. */
function quickStore() {
  const trees = new Map<string, Record<string, string>>();
  const store = WorkspaceSnapshots.prototype;
  const snapshot = async (cwd: string) => {
    const files = readdirSync(cwd, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    const said = files.map((f) => join(f.parentPath, f.name)).map((path) => [relative(cwd, path).replaceAll("\\", "/"), readFileSync(path, "utf8")]);
    const tree = JSON.stringify(said.sort());
    trees.set(tree, Object.fromEntries(said));
    return tree;
  };
  const changed = async (_cwd: string, from: string, to: string) => {
    const [a, b] = [trees.get(from)!, trees.get(to)!];
    const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((path) => a[path] !== b[path]);
    return differ.map((path) => ({ path, status: !(path in a) ? "A" : !(path in b) ? "D" : "M" }));
  };
  const diff = async (cwd: string, from: string, to: string) => (await changed(cwd, from, to)).map((f) => ({ ...f, added: 1, removed: 0, binary: false }));
  const paths = async (_cwd: string, tree: string) => Object.keys(trees.get(tree)!);
  const mocks = Object.entries({ snapshot, changed, diff, paths, keep: () => {} }).map(([name, does]) =>
    mock.method(store as unknown as Record<string, () => unknown>, name, does as () => unknown),
  );
  return () => {
    for (const m of mocks) m.mock.restore();
  };
}

/** Where the engine or an agent stops. */
export type Stop =
  /** The engine, at a commit. `away`: it is back only once the turn it stopped in is over. Else at once, and the agent makes its call again. */
  | { commit: number; before?: boolean; away?: boolean }
  /**
   * The engine, right after the `handoff`th time something reached an agent's client: a wake-up, a message, or the
   * owner's reply from the app. The client has it, and nothing the engine would record of that is written.
   */
  | { handoff: number }
  /**
   * An agent's client closes before the `call`th tool call of the run, or, with `after`, right after it. It is opened
   * again a minute later. The engine had seen it at work, as it does every 20 seconds (wakes.test.ts has one it hadn't).
   */
  | { call: number; after?: boolean };

export interface Told {
  /** What the owner had to do beyond the goal and the plan, each with why. */
  owner: string[];
  /** What is wrong with how it ended, in words. */
  wrong: string[];
  commits: number;
  sentBefore: number[];
  /** How often something reached an agent's client. */
  handoffs: number;
  calls: number;
  /** Where it stopped. */
  where: string;
  /** What this stop may cost the owner by the record, as told by what was under way at that moment. */
  may: RegExp[];
  /**
   * How the tasks stood in the ledger right after each commit of the first engine, by the commit's number: each task's
   * key, its status and how many offers of it there are, as `a:done:1 b:open:1`. The last one is what a stop left:
   * the engine that starts after it isn't watched.
   */
  tasks: string[];
}

const GOAL = "Do a, then b, each in a file of its own.";
const ANSWER = "The one named after the task.";

/** The run with that stop, to its end. `answers`: who answers the worker's blocker, its leader or, with a leader that only reads, the owner. */
export async function withStop(stop?: Stop, answers: "leader" | "owner" = "leader"): Promise<Told> {
  // An engine that couldn't start leaves its ledger open, so closing the harness fails too: the first reason is told.
  let first: unknown;
  const run = rehearse(async (h) => {
    const commits = new Commits();
    const git = quickStore();
    const say = console.error;
    console.error = () => {};
    try {
      return await play(h, commits, stop, answers);
    } catch (error) {
      first = error;
      throw error;
    } finally {
      console.error = say;
      commits.close();
      git();
    }
  });
  return run.catch((error) => {
    throw first ?? error;
  });
}

async function play(h: Harness, commits: Commits, stop: Stop | undefined, answers: "leader" | "owner"): Promise<Told> {
  const told: Told = { owner: [], wrong: [], commits: 0, sentBefore: [], handoffs: 0, calls: 0, where: "", may: [], tasks: commits.states };
  const team = await setUpTeam(h, { firstContactApproval: false });
  const role = (session: string) => (session === team.leader ? "leader" : session === team.worker ? "worker" : "reviewer");
  const path = h.parts.db.location()!;
  // Only what is committed: another connection sees nothing else.
  commits.probe = () => {
    const ledger = new DatabaseSync(path, { readOnly: true });
    try {
      const tasks = ledger
        .prepare(
          `SELECT rt.key, json_extract(t.body, '$.status') AS status, (SELECT count(*) FROM work_offers o WHERE o.task = rt.task) AS offers
             FROM team_run_tasks rt JOIN work_tasks t ON t.id = rt.task ORDER BY rt.position`,
        )
        .all() as Array<{ key: string; status: string; offers: number }>;
      return tasks.map((t) => `${t.key}:${t.status}:${t.offers}`).join(" ");
    } finally {
      ledger.close();
    }
  };
  let doing = "";
  /** Whose turn it is. */
  let inTurn: string | undefined;
  const away = stop && "commit" in stop && stop.away === true;
  /** Another engine starts where the last one ended. */
  const back = async () => {
    if (!commits.dead) return;
    told.where ||= `${doing}, at "${commits.wrote.at(-1) ?? ""}"`;
    // A wake-up whose send was allowed may have left. What a worker's turn changed can't be measured across a stop.
    const ledger = new DatabaseSync(path, { readOnly: true });
    const sending = ledger.prepare("SELECT recipient FROM team_wakes WHERE state = 'sending'").all() as Array<{ recipient: string }>;
    ledger.close();
    for (const { recipient } of sending) told.may.push(new RegExp(`^an uncertain wake-up for the ${role(recipient)}: `));
    if (inTurn === team.worker) told.may.push(/^[ab]: unassessed, unassessed (no-baseline of the worker, unassessed )?not-measured of the worker$/);
    // The leader was told of a blocker, and its turn ended without an answer that arrived.
    if (inTurn === team.leader && away) told.may.push(/^b: worker-blocked$/);
    await h.stop();
    commits.dead = false;
    commits.arm(undefined);
    await h.start();
  };
  /** Time passes. A look at a folder has ten seconds, so none is under way meanwhile. */
  const later = async (ms: number) => {
    await h.parts.teamBaselines.settled().catch(() => {});
    h.advance(ms);
  };
  const reopen: string[] = [];
  const arrived: Arrival[] = [];
  const during =
    (script: Script): Script =>
    async (turn: TurnContext) => {
      arrived.push(...turn.arrivals);
      const call: TurnContext["call"] = async (tool, args) => {
        const n = ++told.calls;
        const closes = stop && "call" in stop && stop.call === n;
        if (closes) {
          told.where = `${role(turn.session.key)}, ${stop.after ? "after" : "before"} ${tool}`;
          reopen.push(turn.session.key);
          await later(20_000);
          await h.tick();
          if (!stop.after) throw new AgentGone();
        }
        doing = `${role(turn.session.key)}, ${tool}`;
        const answer = await turn.call(tool, args);
        if (closes) throw new AgentGone();
        if (!commits.dead || away) return answer;
        await back();
        return turn.call(tool, args);
      };
      if (!away) await back();
      await script({ ...turn, call });
    };
  const plan = (goal: string) => {
    const whole = teamPlan(goal, team);
    return { ...whole, tasks: whole.tasks.slice(0, 2) };
  };
  h.agents.script(team.leader, during(leader({ plan, ...(answers === "leader" && { answer: ANSWER }) })));
  h.agents.script(team.worker, during(worker({ sloppyFirst: ["a"], asksFirst: ["b"] })));
  h.agents.script(team.reviewer, during(reviewer()));
  let handoffs = 0;
  /** Its client has it from here on, whatever becomes of the engine. */
  const reached = (session: string, what: string) => {
    if (!stop || !("handoff" in stop) || ++handoffs !== stop.handoff) return;
    told.where = `after ${what} reached the ${role(session)}`;
    commits.end();
  };
  h.agents.faults.onDispatch = (session) => {
    if (commits.dead) throw new Stopped();
    commits.handed();
    reached(session, "a delivery");
    return "take";
  };
  h.agents.faults.onReply = (session) => reached(session, "the owner's reply");

  /** Something the engine does, or the owner through it: what it stops in is left where it stands. */
  const unless = async <T>(what: string, does: () => Promise<T>): Promise<T | undefined> => {
    doing = what;
    try {
      const answer = await does();
      if (!commits.dead) return answer;
    } catch (error) {
      if (!commits.dead) throw error;
    }
    await back();
  };
  const goOn = async () => {
    // Longer than half an hour of silence, after which what a session was told of is raised once more, and than the
    // minute that is gathered first.
    for (let idle = 0; idle < 16; ) {
      inTurn = h.agents.queued()[0];
      const ran = await unless("a turn's marks", () => h.agents.run({ turns: 1 }));
      inTurn = undefined;
      await unless("the timers", () => h.tick());
      if (ran || h.agents.queued().length) idle = 0;
      else {
        // The engine looks every 20 seconds, and has to find a client gone twice.
        for (let looks = 0; reopen.length && looks < 3; looks++) {
          await later(20_000);
          await h.tick();
        }
        for (const session of reopen.splice(0)) h.agents.reopen(session);
        await later(idle++ < 7 ? 61_000 : 11 * 60_000);
      }
    }
  };
  /** The owner does something, and does it again if the page shows that it didn't happen. */
  const act = async <T>(what: string, does: () => Promise<T>, done: () => Promise<boolean>) => {
    for (let tries = 0; tries < 2 && !(await done()); tries++) await unless(what, does);
    assert.ok(await done(), what);
  };

  const { engine } = h.parts;
  commits.gone = () => engine.removeAllListeners();
  commits.arm(h.parts.db, stop && "commit" in stop ? stop.commit : undefined, stop && "commit" in stop && stop.before);
  await act(
    "the owner starts the run",
    () => h.owner.startRun(team.project, GOAL, team.leads),
    async () => (await h.owner.runs(team.project)).length > 0,
  );
  await goOn();
  const [{ id: run }] = await h.owner.runs(team.project);
  /** A wake-up of which nobody can tell whether it was sent isn't sent again: the owner is shown it, and dismisses it. */
  const dismissed = async () => {
    const uncertain = (await h.owner.wakes(run)).filter((w) => w.state === "uncertain");
    for (const w of uncertain) {
      told.owner.push(`an uncertain wake-up for the ${role(w.recipient)}: ${w.causes.map((c) => c.reason).join(", ")}`);
      await unless("the owner dismisses a wake-up", () => h.owner.dismissWake(w.id));
    }
    if (uncertain.length) await goOn();
    return uncertain.length > 0;
  };
  let { card } = await h.owner.plans(run);
  if (!card && (await dismissed())) ({ card } = await h.owner.plans(run));
  if (!card) {
    told.wrong.push(`no plan waits for the owner: ${JSON.stringify((await h.owner.wakes(run)).map((w) => [w.state, w.causes.map((c) => c.reason)]))}`);
    return told;
  }
  const { plan: shownPlan } = card;
  await act(
    "the owner approves the plan",
    () => h.owner.approvePlan(shownPlan),
    async () => (await h.owner.plans(run)).plans.some((p) => p.state === "approved"),
  );
  await goOn();
  for (let rounds = 0; ; rounds++) {
    const { run: now } = await shown(h, team);
    if (now.state === "ended") {
      if (now.reason !== "completed") told.wrong.push(`the run ended ${now.reason}`);
      break;
    }
    if (rounds > 5) {
      told.wrong.push("the owner's acts don't end it");
      break;
    }
    // Only what is listed for the owner, with a reason, may stand still.
    const work = now.work.filter((w) => !w.completed && w.phase !== "waiting");
    let acted = false;
    for (const w of work) {
      const why = [...w.needsOwner, ...w.found.map((f) => `${f.reason} ${f.why} of the ${f.session ? role(f.session) : "?"}`), w.listed?.reason].filter(
        Boolean,
      );
      if (!why.length) continue;
      told.owner.push(`${w.key}: ${why.join(", ")}`);
      acted = true;
      const { proposal, claim } = w;
      if (proposal?.state === "pending") await unless("the owner confirms", () => h.owner.confirm(proposal.id, proposal.shown));
      else if (w.can.includes("offer-again")) await unless("the owner offers it again", () => h.owner.offerAgain(w));
      else if (w.listed?.reason === "worker-blocked") await unless("the owner answers", () => h.owner.say(claim!.session, ANSWER));
      else told.wrong.push(`the owner is shown ${w.key} (${why.join(", ")}) and can only ${w.can.join(", ")}`);
    }
    if (!acted && (await dismissed())) continue;
    if (!acted) {
      told.wrong.push(
        `it stands still, and nothing says why: ${JSON.stringify(now.work.map((w) => [w.key, w.phase, w.waits, w.claim?.state, w.proposal?.state]))}`,
      );
      break;
    }
    await goOn();
  }
  await count(h, team, run, told, commits, arrived);
  return told;
}

/** Nothing was sent or charged twice, and no wake-up was lost. */
async function count(h: Harness, team: Team, run: string, told: Told, commits: Commits, arrived: readonly Arrival[]) {
  for (const what of ["id", "text"] as const) {
    const all = arrived.map((a) => a[what]);
    const twice = all.filter((x, i) => all.indexOf(x) !== i);
    if (twice.length) told.wrong.push(`sent twice, by its ${what}: ${twice.join("; ")}`);
  }
  const { run: end } = await shown(h, team);
  const waiting = h.parts.db.prepare("SELECT reason, state FROM team_wake_causes WHERE run = ? AND state = 'waiting'").all(run);
  if (waiting.length) told.wrong.push(`causes wait at the end: ${JSON.stringify(waiting)}`);
  // The owner's own aren't charged. One that nobody can tell of keeps its turn, whether it arrived or not.
  const uncertain = h.parts.db.prepare("SELECT id FROM agent_messages WHERE state = 'uncertain'").all() as Array<{ id: string }>;
  const unknown = uncertain.filter((m) => !arrived.some((a) => a.id === m.id)).length;
  const sent = arrived.filter((a) => a.via === "delivery").length;
  if (end.turnsUsed !== sent + unknown) told.wrong.push(`${sent} deliveries arrived, ${unknown} may have, and ${end.turnsUsed} turns were charged`);
  // What the owner sent a blocked worker is the answer to its blocker once its channel says the client started on it.
  // The one reply the engine stopped on right after its handoff has no id in the ledger, so nobody can ask its channel:
  // it is recorded as not arrived (docs/adr/0007, "The owner's reply"), never left on its way, and the run goes on.
  const said = arrived.filter((a) => a.via === "owner").length;
  const stopped = told.where.startsWith("after the owner's reply") ? 1 : 0;
  const fates = h.parts.db
    .prepare("SELECT state, count(DISTINCT ref) AS n FROM team_blockers_facts WHERE kind = 'answer' AND how = 'o' GROUP BY state")
    .all() as Array<{
    state: string;
    n: number;
  }>;
  const of = (state: string) => Number(fates.find((f) => f.state === state)?.n ?? 0);
  if (of("stands") < said - stopped) told.wrong.push(`${said} answers of the owner's arrived, and ${of("stands")} are recorded`);
  if (of("failed") < stopped || of("sent")) told.wrong.push(`the reply the engine stopped on: ${JSON.stringify(fates)}`);
  told.commits = commits.count;
  told.sentBefore = [...commits.sentBefore];
  told.handoffs = arrived.length;
}
