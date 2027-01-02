// Team, milestone 6 (docs/adr/0007-team-coordination-loop.md, "Wake-ups"; docs/team.md): wake-ups. These tests hold
// that a wake-up is Agent Connector's own fixed text and nothing else, that it goes through the messenger's journal,
// guards, limits and the run's turn, that it is sent at most once, that it never opens or starts a session, that
// each cause is checked by itself, that only what the recipient itself did renews a cause it was told of, that one
// session at a time is given a turn in a folder, and that with no team run a pass writes nothing. Every delivery here is a test agent's: no session is ever started.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { teamLimits } from "../src/config.ts";
import { TEAM_DEFAULTS, WAKE_HOLDS, WAKE_REASONS, type WakeCause, type WakeHold } from "../src/api-types.ts";
import { Billing, type BillingProof } from "../src/billing.ts";
import { type Db, openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import type { ToolCall } from "../src/messaging/agent-tools.ts";
import { frameNotice } from "../src/messaging/framing.ts";
import { type AgentIntegration, type Delivery, type DispatchResult, type Eligibility, Integrations, type Observation } from "../src/messaging/integration.ts";
import type { MessageState } from "../src/messaging/journal.ts";
import { exchangeBudget, sessionRate } from "../src/messaging/limiters.ts";
import { ENGINE_SENDERS, Messenger } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY, type MessagingPolicy } from "../src/messaging/policy.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { catalogDigest, Readiness, readinessOf } from "../src/messaging/readiness.ts";
import { Grants } from "../src/messaging/grants.ts";
import { MIGRATIONS, migrate, SCHEMA_VERSION } from "../src/migrations.ts";
import { deliveryRun } from "./team/delivery-scope.ts";
import { deliveryDraining } from "../src/team-delivery-schema.ts";
import { teamShows } from "../src/team-work.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { needsPlan } from "../src/team-plans.ts";
import { TeamRuns } from "../src/team-runs.ts";
import {
  FOLDER_BUSY_MS,
  LEADER_REASONS,
  REFUSED_RETRY_MS,
  SIGN_OF_LIFE_MS,
  TeamWakes,
  type TeamWakesDeps,
  turnAct,
  UNANSWERED_MS,
  WAKE_TEXT,
  wakeText,
} from "../src/team-wakes.ts";
import { WorkClaims } from "../src/working-claims.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { ClaimError } from "../src/working-errors.ts";
import { WorkingState } from "../src/working-state.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-wakes-"));
after(() => rmSync(root, { recursive: true, force: true }));
const folder = (name: string) => {
  const p = join(root, name);
  mkdirSync(p, { recursive: true });
  return p;
};
const P1 = folder("project-one");
const P2 = folder("project-two");
/** A folder of a session's own in project one: two sessions in one folder wait for each other. */
const own = (name: string) => folder(join("project-one", name));
/**
 * Folders inside project one that can't be told to be in it and in no other, though ordinary placement takes both for
 * part of it: one whose .git file names nothing, and a worktree of project two whose .git file is gone.
 */
const UNTOLD = {
  "its Git file can't be read": own("unreadable"),
  "another project may have a say": own("gone"),
};
writeFileSync(join(UNTOLD["its Git file can't be read"], ".git"), "gitdir");
for (const part of ["objects", "refs", join("worktrees", "gone")]) mkdirSync(join(P2, ".git", part), { recursive: true });
writeFileSync(join(P2, ".git", "HEAD"), "ref: refs/heads/main\n");
writeFileSync(join(P2, ".git", "worktrees", "gone", "commondir"), "../..\n");
writeFileSync(join(P2, ".git", "worktrees", "gone", "gitdir"), `${join(UNTOLD["another project may have a say"], ".git")}\n`);
const WAKES = MIGRATIONS.find((m) => m.description.startsWith("Team: wake-ups"))!;
const GOAL = "Ship the importer, quietly: zebra-quartz-17.";

/**
 * A test-only agent: sessions from a table (id → folder) a test may change, and a Delivery that records each handoff
 * and answers as its script says. `hang` never answers: the engine "stops" in the middle of the handoff.
 */
function fakeAgent(id: string, sessions: Record<string, string>) {
  const dispatched: Array<{ session: string; id: string; text: string; mayWake: boolean }> = [];
  /** What the session's runtime shows of a message, by its journal id: the follower reads it. */
  const evidence = new Map<string, Observation>();
  const state = {
    next: "queued" as "queued" | "refused" | "uncertain" | "hang" | "ask",
    /** With `ask`: the handoff waits until the test answers it here. */
    answer: null as ((result: DispatchResult) => void) | null,
    turn: {} as Record<string, boolean | "unknown">,
    /** Sessions that exist but aren't open: taking a message would need waking them. */
    shut: new Set<string>(),
    blocked: undefined as string | undefined,
    hung: 0,
    /** Runs inside the handoff, where a wrapping delivery waits (the billing check), before its last look. */
    during: null as (() => void) | null,
    /** Whether this delivery asks for the last look itself. Off where the engine's own billing gate wraps it. */
    looks: true,
    /** The message it is checking its session for. The session is taken for it, as managed Grok takes its own. */
    taken: {} as Record<string, string | undefined>,
  };
  /** Taken for a message, except as far as that very message is asked about. */
  const taken = (session: string, message?: string) => state.taken[session] !== undefined && state.taken[session] !== message;
  const delivery: Delivery = {
    get nativeBlocked() {
      return state.blocked;
    },
    availability: (session, request) =>
      taken(session, request?.message) ? { ok: false, reason: "It is busy." } : { ok: true, needsWake: state.shut.has(session) },
    async dispatch(session, message, opts) {
      if (state.next === "hang") {
        state.hung++;
        return new Promise(() => {});
      }
      // As the billing gate does after its own wait: the engine's last look, then the handoff with nothing between.
      state.taken[session] = message.id;
      state.during?.();
      if (state.looks) await opts.beforeLook?.();
      const stopped = state.looks ? opts.lastLook?.() : undefined;
      delete state.taken[session];
      if (stopped) return { state: "refused", reason: stopped };
      if (state.next === "refused") return { state: "refused", reason: "no" };
      dispatched.push({ session, id: message.id, text: message.text, mayWake: opts.mayWake });
      if (state.next === "ask") return new Promise<DispatchResult>((resolve) => (state.answer = resolve));
      return state.next === "queued" ? { state: "queued", receipt: message.id } : { state: "uncertain", reason: "maybe" };
    },
    observe: (_s, m) => evidence.get(m.id) ?? (m.receipt ? "pending" : "unknown"),
    turnActive: async (session, message) => taken(session, message) || (state.turn[session] ?? false),
  };
  const info = (sessionId: string) => ({ agent: id, sessionId, title: `${id} ${sessionId}`, workspace: sessions[sessionId] ?? null });
  const integration: AgentIntegration = {
    id,
    tools: ["whoami", "list_sessions", "send_message", "get_replies", "list_tasks"],
    sessions: {
      async eligibility(sessionId): Promise<Eligibility> {
        return sessionId in sessions ? { ok: true, session: info(sessionId) } : { ok: false, reason: "No such session." };
      },
      // Where the session works now, read without waiting, as Claude Code's registry and Codex's ledger give it.
      folderNow: (sessionId) => (sessionId in sessions ? (sessions[sessionId] ?? null) : undefined),
      list: () => Object.keys(sessions).map(info),
    },
    delivery,
  };
  return { integration, dispatched, evidence, state, sessions };
}

const who = (agent: string, sessionId: string, workspace: string): AgentSessionPrincipal => ({
  kind: "agent-session",
  agent,
  sessionId,
  workspace,
  evidence: [{ kind: "runtime-corroborated", source: "test" }],
  trust: "corroborated",
});
const A1 = who("alpha", "a1", P1);
const A2 = who("alpha", "a2", P1);
const B2 = who("beta", "b2", P1);

let setups = 0;

/**
 * alpha (a1, a2 in project one) and beta (b2 in project one; b1 in project two), messaging on, Team wired as the
 * engine wires it. The modules that raise causes are stood in for by sets: an offer, a proposal or an event stands
 * while its id isn't in `gone`. `task-stalled` and `plan-decided` are left to nobody, for the rule about such a
 * reason. What the engine itself registers is in test/team-wakes-engine.test.ts.
 */
function setup(
  opts: {
    db?: Db;
    time?: { now: number };
    wakes?: boolean;
    /** The ledger is one of an earlier version, before what this one adds. */
    oldLedger?: boolean;
    /** Exercise real claim and blocker reporting with scoped leader identities. */
    blockers?: boolean;
    showsPlan?: boolean;
    /** False: the run has no tasks yet. */
    tasks?: boolean;
    alphaProof?: () => Promise<BillingProof>;
    /** Alpha's provider bills its own queue, which the owner accepted: nothing is proved before a delivery. */
    alphaManaged?: boolean;
    readiness?: TeamWakesDeps["readiness"];
    unseen?: TeamWakesDeps["unseen"];
    looksAnew?: TeamWakesDeps["looksAnew"];
    /** The owner's settings. */
    limits?: TeamWakesDeps["limits"];
  } = {},
) {
  const db = opts.db ?? openDb(":memory:");
  const time = opts.time ?? { now: 1_700_000_000_000 };
  const clock = () => ++time.now;
  const projects = new Projects(db);
  projects.register(P1);
  projects.register(P2);
  const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
  const ids = { P1: projectOf(P1)!, P2: projectOf(P2)! };
  const access = new AgentAccess(db);
  const alpha = fakeAgent("alpha", { a1: own("a1"), a2: own("a2") });
  const beta = fakeAgent("beta", { b1: P2, b2: own("b2") });
  // With `alphaProof`, the agents are behind the engine's own billing gate, and alpha proves each delivery with this.
  if (opts.alphaProof) alpha.integration.billing = { verify: opts.alphaProof };
  if (opts.alphaManaged) alpha.integration.billing = { providerManaged: true };
  const billing = new Billing(db);
  const integrations = (opts.alphaProof || opts.alphaManaged ? new Integrations({ billing }) : new Integrations())
    .register(alpha.integration)
    .register(beta.integration);
  if (opts.alphaManaged) {
    const rule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
    const change = { provider: "alpha", revision: billing.view(integrations.all()).revision, rule, acceptProviderBilling: true };
    assert.equal(billing.change({ kind: "user" }, change, integrations.all()), undefined);
  }
  const ws = new WorkingState(db);
  const runs: TeamRuns = new TeamRuns(db, { settings: (project) => claims.settings(project), clock });
  const claims: WorkClaims = new WorkClaims(db, ws, {
    access,
    projectOf,
    ...(opts.blockers && {
      scopeIdentity: () => "test",
      scopeProject: projectOf,
      teamWork: { causes: { arise: (...args) => wakes.arise(...args) } },
    }),
    // Which projects a ledger names is read from every table of this version; an older ledger has only its registered ones.
    projectNow: (folder) => (opts.oldLedger ? projectOf(folder) : projects.onlyProject(folder)),
    sessionNow: async (p) => {
      const listed = await integrations.get(p.agent)?.sessions?.eligibility(p.sessionId);
      return listed && "ok" in listed && listed.ok ? { workspace: listed.session.workspace } : null;
    },
    team: runs,
    clock,
  });
  const policy: MessagingPolicy = { ...DEFAULT_POLICY, enabled: true, firstContactApproval: false, sendsPerMinute: 30 };
  const messenger = new Messenger(db, integrations, {
    projects,
    access,
    policy: () => policy,
    limiters: (ledger, exchanges) => [exchangeBudget(exchanges), sessionRate(ledger), runs.limiter],
  });
  const gone = new Set<string>();
  /** Records nothing can be done about at this moment, or that can't be told, by id. */
  const later = new Set<string>();
  /** Records whose owning module fails when it is asked about them, by id. */
  const broken = new Set<string>();
  /** Records a list_tasks answer wouldn't show its caller, by id. */
  const hidden = new Set<string>();
  /** Sessions working is what a test says, or with null the engine's own count of those at work. */
  const readings: { workingSessions: number | null; freeMemoryMb: number; freeDiskMb: number | undefined } = {
    workingSessions: 0,
    freeMemoryMb: 100_000,
    freeDiskMb: 100_000,
  };
  let changes = 0;
  const wakes: TeamWakes = new TeamWakes(db, {
    runs,
    integrations,
    access,
    projectNow: (folder) => projects.onlyProject(folder),
    leadsTo: (folder) => projects.leadsTo(folder),
    send: opts.wakes === false ? async () => ({ heldBack: "test", reason: "off" }) : messenger.engineSender("team-wakes"),
    settings: (project) => claims.settings(project),
    workingSessions: () => readings.workingSessions,
    freeMemoryMb: () => readings.freeMemoryMb,
    freeDiskMb: () => readings.freeDiskMb,
    ...(opts.readiness && { readiness: opts.readiness }),
    ...(opts.limits && { limits: opts.limits }),
    ...(opts.unseen && { unseen: opts.unseen }),
    ...(opts.looksAnew && { looksAnew: opts.looksAnew }),
    clock,
    onChange: () => changes++,
  });
  for (const reason of ["task-offered", "review-ready", "changes-requested", "task-blocked", "task-done"] as const) {
    wakes.stands.register(reason, (cause) => {
      if (broken.has(cause.subject)) throw new Error("It can't be read.");
      return later.has(cause.subject) ? null : !gone.has(cause.subject);
    });
    // The owning module says whether this very answer showed the record: here, any answer about the run's project does,
    // unless the test hides the record.
    if (opts.blockers && reason === "task-blocked") wakes.shows.register(reason, teamShows(db)[reason]);
    else
      wakes.shows.register(reason, (cause, _recipient, run, answer) => (answer as { project?: unknown }).project === run.project && !hidden.has(cause.subject));
  }
  wakes.stands.register("plan-requested", (_cause, _recipient, run) => needsPlan(db, run.id));
  // These claims are given no plans, so no answer here shows the run. A test that needs one that does says so.
  if (opts.showsPlan) wakes.shows.register("plan-requested", (_cause, _recipient, run, answer) => (answer as { project?: unknown }).project === run.project);
  const listTasks = wakes.watching(workingStateTools(claims).find((t) => t.name === "list_tasks")!);
  let n = 0;
  const keys = `w${++setups}-`;
  /**
   * The session's own list_tasks call, through the watched tool. It is in the turn that the wake-up handed to it
   * started, so its client has taken that message by then.
   */
  const read = (principal: AgentSessionPrincipal) => {
    db.prepare(
      "UPDATE agent_messages SET state = 'observed', updated_at = ? WHERE to_agent = ? AND to_session = ? AND state = 'queued' AND id IN (SELECT message FROM team_wakes)",
    ).run(time.now, principal.agent, principal.sessionId);
    return listTasks.run({ principal, idempotencyKey: `${keys}r${++n}`, args: {} } as ToolCall) as Promise<{ project: string | null }>;
  };
  /**
   * Team on in project one, a1 its leader, and a run with this turn limit and the tasks t0, t1 and t2. Its start asks
   * the leader for a plan.
   */
  const started = async (turnLimit = 30) => {
    claims.setSettings(ids.P1, { mode: "ask", team: "ask" });
    const leader = (await claims.designate(ids.P1, "alpha:a1", "leader-2")).designation;
    const run = runs.start(ids.P1, { goal: GOAL, leader, turnLimit });
    if (opts.tasks !== false && !ws.task("t0")) {
      ws.create(["t0", "t1", "t2"].map((id) => ({ id, title: id, objective: `Do ${id}.`, acceptance: ["It works"], project: ids.P1 })));
      for (const id of ["t0", "t1", "t2"]) runs.recordTask(run.id, { task: id, key: id, revision: ws.task(id)!.revision });
    }
    return { leader, run };
  };
  /** The same, with the plan request sent to the leader and read by it: one turn used, nothing waiting. */
  const settled = async (turnLimit = 30) => {
    const out = await started(turnLimit);
    await wakes.tick();
    await read(A1);
    assert.deepEqual([alpha.dispatched.length, runs.run(out.run.id)!.turnsUsed, wakes.list()[0]?.state], [1, 1, "answered"]);
    return out;
  };
  const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  const written = () => count("SELECT total_changes() AS n");
  const tick = () => wakes.tick();
  /** The wake-ups of a recipient, oldest first, as [state, hold, reasons and subjects]. */
  const of = (recipient: string) =>
    wakes
      .list()
      .filter((w) => w.recipient === recipient)
      .reverse()
      .map((w) => [w.state, w.hold, w.causes.map((c) => `${c.reason}:${c.subject}`).join(" ")]);
  const used = (run: string) => runs.run(run)!.turnsUsed;
  return {
    db,
    time,
    ids,
    projects,
    access,
    alpha,
    beta,
    integrations,
    ws,
    claims,
    runs,
    messenger,
    policy,
    wakes,
    gone,
    later,
    broken,
    hidden,
    readings,
    read,
    started,
    settled,
    count,
    written,
    tick,
    of,
    used,
    changed: () => changes,
  };
}

const offer = (subject: string, task: string | null = null) => ({ reason: "task-offered" as const, subject, task });
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ClaimError) return error.code;
    throw error;
  }
  return null;
};

test("workstream wakes reserve the original run only, and a task read answers only a shown cause", async () => {
  const s = setup({ showsPlan: true });
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const a = deliveryRun(s.db, s.ids.P1, "alpha:a1");
  const b = deliveryRun(s.db, s.ids.P1, "beta:b2", 1);
  s.runs.pause(a.id);
  await s.tick();
  const wake = s.wakes.list().find((w) => w.run === b.id)!;
  assert.equal(wake.state, "sent", JSON.stringify(wake));
  assert.deepEqual([s.used(a.id), s.used(b.id)], [0, 1]);
  assert.equal(s.db.prepare("SELECT run FROM team_delivery_bindings WHERE message = ?").get(wake.messageId!)?.run, b.id);
  assert.equal(deliveryDraining(s.db, "beta:b2"), true);
  s.wakes.seen("beta:b2", { project: s.ids.P2 }, s.wakes.mark());
  assert.equal(s.wakes.wake(wake.id)!.state, "sent");
  s.wakes.seen("alpha:a1", { project: s.ids.P1 }, s.wakes.mark());
  assert.equal(s.wakes.wake(wake.id)!.state, "sent");
  s.wakes.seen("beta:b2", { project: s.ids.P1 }, s.wakes.mark());
  assert.equal(s.wakes.wake(wake.id)!.state, "answered");
  assert.equal(deliveryDraining(s.db, "beta:b2"), true, "a read while the prompt is queued cannot prove it arrived");
  s.beta.evidence.set(wake.messageId!, "observed");
  s.messenger.follow();
  assert.equal(deliveryDraining(s.db, "beta:b2"), false);
});

test("workstream wakes hold a cause for an unrelated recipient before any debit", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const a = deliveryRun(s.db, s.ids.P1, "alpha:a1");
  const b = deliveryRun(s.db, s.ids.P1, "beta:b2");
  s.runs.pause(b.id);
  s.alpha.state.shut.add("a1");
  s.wakes.arise(offer("other"), "beta:b2", a.id);
  await s.tick();
  assert.deepEqual([s.used(a.id), s.used(b.id)], [0, 0]);
  assert.equal(s.count("SELECT count(*) AS n FROM team_turns"), 0);
  assert.equal(s.count("SELECT count(*) AS n FROM agent_messages"), 0);
  assert.equal(s.beta.dispatched.length, 0);
});

test("workstream wakes keep uncertain handoffs through retention until the owner dismisses", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const a = deliveryRun(s.db, s.ids.P1, "alpha:a1");
  s.alpha.state.next = "uncertain";
  await s.tick();
  const wake = s.wakes.list()[0]!;
  assert.equal(wake.state, "uncertain");
  assert.equal(deliveryDraining(s.db, "alpha:a1"), true);
  s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
  assert.equal(s.messenger.journal.get(wake.messageId!), undefined);
  assert.equal(deliveryDraining(s.db, "alpha:a1"), true);
  s.wakes.dismiss(wake.id);
  assert.equal(deliveryDraining(s.db, "alpha:a1"), false);
  assert.equal(s.used(a.id), 1);
});

test("a settled workstream wake with a lost delivery still has an owner decision after journal retention", async (t) => {
  for (const upgrade of [false, true]) {
    const file = join(root, `settled-wake-${upgrade}.db`);
    const old = MIGRATIONS.filter((m) => m.version <= 47);
    const s = setup({ db: openDb(file, upgrade ? old : undefined), time: { now: Date.now() }, showsPlan: true });
    t.after(() => {
      if (s.db.isOpen) s.db.close();
    });
    const project = s.ids.P1;
    s.claims.setSettings(project, { mode: "ask", team: "ask" });
    const run = deliveryRun(s.db, project, "alpha:a1");
    await s.tick();
    const wake = s.wakes.list()[0]!;
    const message = wake.messageId!;
    const id = "delivery:" + message;
    // A read can answer the wake while its message is still queued. On an old ledger, loss of the
    // receipt alone was enough to strand that session. A timeout now exposes the same gap.
    if (upgrade) s.wakes.seen("alpha:a1", { project }, s.wakes.mark());
    s.time.now = wake.sentAt! + UNANSWERED_MS;
    await s.tick();
    assert.equal(s.wakes.wake(wake.id)!.state, upgrade ? "answered" : "unanswered");
    assert.equal(s.runs.execution(project).unresolved, undefined);
    await assert.rejects(s.runs.resolveHandoff(project, id), { code: "stale" });
    s.runs.stop(run.id);
    s.time.now += 60 * 60_000;
    if (upgrade) s.alpha.evidence.set(message, "unknown");
    s.messenger.follow(s.time.now);
    await s.tick();
    assert.equal(s.messenger.journal.get(message)!.state, "uncertain");
    assert.equal(deliveryDraining(s.db, "alpha:a1"), true);
    assert.throws(() => run.start(), /Team session unavailable/);
    assert.equal(s.runs.execution(project).unresolved?.[0]?.id, upgrade ? undefined : id);
    const facts = (db: Db) => [
      db.prepare("SELECT * FROM team_wakes WHERE id=?").get(wake.id),
      db.prepare("SELECT * FROM team_wake_causes WHERE wake=?").all(wake.id),
      db.prepare("SELECT * FROM team_delivery_bindings WHERE message=?").get(message),
      db.prepare("SELECT * FROM team_turns WHERE message=?").get(message),
    ];
    const before = facts(s.db);
    const settings = s.claims.settings(project);
    s.messenger.retain(s.time.now + (s.policy.metadataRetentionDays + 1) * 86400000);
    assert.equal(s.messenger.journal.get(message), undefined);
    assert.equal(deliveryDraining(s.db, "alpha:a1"), true);
    s.db.close();
    const db = openDb(file);
    try {
      assert.throws(() => migrate(db, old), /newer than this Agent Connector/);
      const restarted = new TeamRuns(db, { integrations: s.integrations, settings: () => settings });
      assert.equal(restarted.execution(project).unresolved?.[0]?.id, id);
      assert.equal(restarted.execution(s.ids.P2).unresolved, undefined);
      await assert.rejects(restarted.resolveHandoff(s.ids.P2, id), { code: "stale" });
      s.alpha.state.turn.a1 = true;
      await assert.rejects(restarted.resolveHandoff(project, id), { code: "stale" });
      s.alpha.state.turn.a1 = false;
      assert.equal(deliveryDraining(db, "alpha:a1"), true);
      await restarted.resolveHandoff(project, id);
      await assert.rejects(restarted.resolveHandoff(project, id), { code: "stale" });
      assert.equal(deliveryDraining(db, "alpha:a1"), false);
      // What the upgrade added to the delivery's binding is empty: it is nobody's wake-up as a coordinator or an arbiter.
      const attends = upgrade ? { attend_run: null, attend_wake: null, attend_revision: null, attend_arbitration: null } : {};
      assert.deepEqual(facts(db), [before[0], before[1], { ...(before[2] as object), ...attends, __proto__: null }, before[3]]);
      assert.deepEqual([restarted.run(run.id)!.turnsUsed, s.alpha.dispatched.length], [1, 1]);
      assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE action='work-resolve-handoff' AND subject=?").get(id)?.n, 1);
    } finally {
      db.close();
    }
  }
});

test("only a settled, bound wake with an unresolved delivery can use handoff confirmation", async () => {
  for (const mode of ["outstanding", "live", "unbound", "observed", "failed", "reconnected"] as const) {
    const s = setup({ time: { now: Date.now() } });
    const project = s.ids.P1;
    s.claims.setSettings(project, { mode: "ask", team: "ask" });
    const run = mode === "unbound" ? (await s.started()).run : deliveryRun(s.db, project, "alpha:a1");
    await s.tick();
    const wake = s.wakes.list()[0]!;
    const message = wake.messageId!;
    const id = "delivery:" + message;
    const delivery = s.alpha.integration.delivery!;
    if (mode === "outstanding") {
      s.alpha.evidence.set(message, "unknown");
      s.messenger.follow(wake.sentAt! + 1);
    }
    if (mode === "live") delivery.pendingActive = (session, key) => session === "a1" && key === message;
    s.time.now = Math.max(wake.sentAt!, s.messenger.journal.get(message)!.updatedAt) + 61 * 60_000;
    s.messenger.follow(s.time.now);
    await s.tick();
    const settled = mode === "outstanding" ? "uncertain" : "unanswered";
    assert.equal(s.wakes.wake(wake.id)!.state, settled);
    assert.equal(s.messenger.journal.get(message)!.state, mode === "live" ? "queued" : "uncertain");
    s.runs.stop(run.id);
    const runs = new TeamRuns(s.db, { integrations: s.integrations, settings: (p) => s.claims.settings(p) });
    if (mode === "observed" || mode === "failed" || mode === "reconnected") {
      assert.equal(runs.execution(project).unresolved?.[0]?.id, id);
      // A receipt between the first read and the owner's transaction supersedes that decision.
      delivery.turnActive = async () => {
        if (mode === "reconnected") delivery.pendingActive = (session, key) => session === "a1" && key === message;
        else s.alpha.evidence.set(message, mode === "observed" ? mode : { failed: "closed" });
        s.messenger.follow(++s.time.now);
        return false;
      };
    } else assert.equal(runs.execution(project).unresolved, undefined);
    await assert.rejects(runs.resolveHandoff(project, id), { code: "stale" }, mode);
    if (mode === "reconnected") {
      assert.equal(runs.execution(project).unresolved, undefined);
      delivery.pendingActive = () => false;
      assert.equal(runs.execution(project).unresolved?.[0]?.id, id);
    }
    assert.equal(s.count("SELECT count(*) AS n FROM team_delivery_resolutions"), 0);
    if (mode === "observed" || mode === "failed") assert.equal(s.messenger.journal.get(message)!.state, mode);
    else assert.equal(deliveryDraining(s.db, "alpha:a1"), true);
    assert.deepEqual([s.wakes.wake(wake.id)!.state, s.used(run.id), s.alpha.dispatched.length], [settled, 1, 1]);
    s.db.close();
  }
});

test("workstream wakes share one slot across continuously eligible runs, even with older work in the first", async () => {
  const s = setup({ showsPlan: true, limits: () => ({ workingSessions: 1, freeMemoryMb: 512, leaderDigestMs: 0 }) });
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const a = deliveryRun(s.db, s.ids.P1, "alpha:a1");
  for (const session of ["a2", "a3"]) {
    s.alpha.sessions[session] = own(session);
    s.ws.create([{ id: session, title: session, objective: "Do it", acceptance: ["Done"], project: s.ids.P1 }]);
    s.runs.recordTask(a.id, { task: session, key: session, revision: s.ws.task(session)!.revision, agent: "alpha:" + session });
    s.wakes.arise(offer("offer-" + session, session), "alpha:" + session, a.id);
  }
  const b = deliveryRun(s.db, s.ids.P1, "beta:b2");
  const used = () => [s.used(a.id), s.used(b.id)];
  s.readings.freeMemoryMb = 511;
  await s.tick();
  assert.deepEqual(used(), [0, 0]);
  assert.ok(s.wakes.list().every((w) => w.hold === "low-memory"));
  s.readings.freeMemoryMb = 512;
  await s.tick();
  assert.deepEqual(used(), [1, 0]);
  assert.equal(s.alpha.dispatched[0]!.session, "a1");
  await s.tick();
  assert.deepEqual(used(), [1, 0], "a queued handoff still takes the only slot");
  // The older backlog in A doesn't get a second turn before B. Delay B's client lookup intentionally.
  const eligibility = s.beta.integration.sessions!.eligibility;
  s.beta.integration.sessions!.eligibility = async (id) => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return eligibility(id);
  };
  await s.read(A1);
  await s.tick();
  assert.deepEqual(used(), [1, 1]);
  await s.read(who("beta", "b2", own("b2")));
  s.wakes.arise(offer("next-b"), "beta:b2", b.id);
  await s.tick();
  assert.deepEqual(used(), [2, 1]);
  assert.equal(s.alpha.dispatched[1]!.session, "a2");
  await s.read(who("alpha", "a2", own("a2")));
  await s.tick();
  assert.deepEqual(used(), [2, 2]);
});

test("workstream wakes keep simultaneous worker blockers separate and a late receipt cannot answer a replacement", async () => {
  const s = setup({ blockers: true });
  s.claims.setSettings(s.ids.P1, { mode: "allow", team: "ask" });
  const a = deliveryRun(s.db, s.ids.P1, "alpha:a1");
  const b = deliveryRun(s.db, s.ids.P1, "beta:b2");
  s.alpha.sessions.a3 = own("a3");
  s.alpha.sessions.a4 = own("a4");
  let request = 0;
  const caller = (principal: AgentSessionPrincipal) => ({ principal, integration: principal.agent, request: "claim-" + ++request });
  const blocked = (session: string, task: string) => {
    const worker = who("alpha", session, s.alpha.sessions[session]!);
    const claim = s.claims.claim(caller(worker), task);
    assert.ok(claim.ok, JSON.stringify(claim));
    const reported = s.claims.report(caller(worker), { claim: claim.claim, progress: "blocked", blocker: "I need access." });
    assert.ok(reported.ok, JSON.stringify(reported));
    return { worker, claim: claim.claim };
  };
  const create = (task: string, run: string, session: string) => {
    s.ws.create([{ id: task, title: task, objective: "Do it", acceptance: ["Done"], project: s.ids.P1 }]);
    s.db.prepare("UPDATE work_task_scopes SET scope=(SELECT leader_scope FROM team_runs WHERE id=?), identity='test' WHERE task=?").run(run, task);
    s.runs.recordTask(run, { task, key: task, revision: s.ws.task(task)!.revision, agent: "alpha:" + session });
    return blocked(session, task);
  };
  const first = create("task-a", a.id, "a2");
  create("task-b", b.id, "a3");
  const supervised = (principal: AgentSessionPrincipal) =>
    s.claims
      .view(caller(principal))
      .tasks.filter((task) => task.overseen)
      .map((task) => task.id);
  assert.deepEqual(supervised(A1), ["task-a"]);
  assert.deepEqual(supervised(B2), ["task-b"]);
  const wakeState = (run: string) => s.db.prepare("SELECT state FROM team_wake_causes WHERE run = ? AND reason = 'task-blocked'").get(run)?.state;
  assert.deepEqual([wakeState(a.id), wakeState(b.id)], ["waiting", "waiting"]);
  s.wakes.seen("alpha:a1", { project: s.ids.P1, tasks: [] }, s.wakes.mark());
  assert.deepEqual([wakeState(a.id), wakeState(b.id)], ["waiting", "waiting"]);
  await s.read(A1);
  assert.deepEqual([wakeState(a.id), wakeState(b.id)], ["seen", "waiting"]);
  const queued = await s.messenger.send({
    from: A1,
    presenter: "alpha:a1",
    to: { agent: "alpha", sessionId: "a2" },
    text: "Answer for the original worker",
    idempotencyKey: "one",
  });
  assert.equal(queued.state, "queued", queued.reason);
  const facts = () =>
    s.db
      .prepare("SELECT task,kind FROM team_blockers_facts ORDER BY id")
      .all()
      .map(({ task, kind }) => [task, kind]);
  assert.deepEqual(facts(), [["task-a", "told"]]);
  assert.ok(s.claims.release(caller(first.worker), { claim: first.claim, reason: "Replacement" }).ok);
  s.runs.setAgent("task-a", "alpha:a4");
  blocked("a4", "task-a");
  s.alpha.evidence.set(queued.id!, "observed");
  s.messenger.follow();
  assert.equal(s.messenger.journal.get(queued.id!)!.state, "observed");
  assert.deepEqual(facts(), [["task-a", "told"]]);
  assert.equal(wakeState(b.id), "waiting");
  assert.deepEqual([s.used(a.id), s.used(b.id)], [1, 0]);
});

test("workstream wakes preserve their original generation after journal cleanup, including departure and return", async () => {
  for (const reassigned of [true, false]) {
    const s = setup({ showsPlan: true });
    s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
    s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
    const run = deliveryRun(s.db, s.ids.P1, "alpha:a1");
    await s.tick();
    const wake = s.wakes.list()[0]!;
    const state = () => [s.wakes.wake(wake.id)!.state, s.db.prepare("SELECT state FROM team_wake_causes WHERE run = ?").get(run.id)?.state];
    assert.deepEqual(state(), ["sent", "sent"]);
    assert.throws(() => s.db.prepare("UPDATE team_wakes SET recipient_epoch = NULL WHERE id = ?").run(wake.id), /original recipient generation/);
    s.alpha.evidence.set(wake.messageId!, "observed");
    s.messenger.follow();
    if (reassigned) {
      s.db.prepare("UPDATE team_runs SET leader=NULL WHERE id=?").run(run.id);
      s.db.prepare("UPDATE team_runs SET leader=? WHERE id=?").run(run.leader, run.id);
      s.wakes.seen("alpha:a1", { project: s.ids.P1 }, s.wakes.mark());
      assert.deepEqual(state(), ["sent", "sent"]);
    }
    s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
    assert.equal(s.messenger.journal.get(wake.messageId!), undefined);
    s.wakes.seen("alpha:a1", { project: s.ids.P2 }, s.wakes.mark());
    assert.deepEqual(state(), ["sent", "sent"]);
    s.wakes.seen("alpha:a1", { project: s.ids.P1 }, s.wakes.mark());
    assert.deepEqual(state(), reassigned ? ["sent", "sent"] : ["answered", "seen"]);
  }
});

// ---- storage ----

test("migration 44 exactly, after every earlier milestone's, and an upgrade keeps a run it finds", async () => {
  assert.equal(WAKES.version, 44);
  assert.deepEqual(
    MIGRATIONS.filter((m) => m.version > TEAM_STEPS.after && m.version <= WAKES.version).map((m) => m.version),
    [...TEAM_STEPS.steps.map((s) => s.version), 44],
  );
  const dir = mkdtempSync(join(root, "upgrade-"));
  const file = join(dir, "ledger.db");
  // As the milestones' own migrations leave it, not as this branch's list would.
  const old = ledgerAt(file, 43);
  assert.equal(Number((old.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), 43);
  assert.equal(old.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'team_wakes'").get(), undefined);
  const s0 = setup({ db: old, wakes: false, oldLedger: true });
  s0.claims.setSettings(s0.ids.P1, { mode: "ask", team: "ask" });
  const leader = (await s0.claims.designate(s0.ids.P1, "alpha:a1", "leader-2")).designation;
  const run = s0.runs.start(s0.ids.P1, { goal: GOAL, leader });
  old.close();

  const db = openDb(file);
  assert.deepEqual(migrate(db), []);
  assert.equal(Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) >= WAKES.version, true);
  const s = setup({ db });
  assert.deepEqual([s.runs.run(run.id)!.state, s.runs.run(run.id)!.leader], ["running", leader]);
  // A run started before wake-ups existed has no cause, and a pass sends nothing for it.
  await s.tick();
  assert.deepEqual([s.wakes.list(), s.alpha.dispatched], [[], []]);
  // What arises afterwards is sent as for any run.
  assert.deepEqual(s.wakes.arise(offer("o1"), "beta:b2", run.id), { arisen: true, renewed: false });
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o1"]]);
  db.close();
});

test("storage: one waiting and one outstanding wake-up per recipient, a settled one never changes, and nothing is deleted", async () => {
  const s = setup();
  const { run } = await s.started();
  const insert = (id: string, recipient: string) =>
    s.db.prepare("INSERT INTO team_wakes(id, run, recipient, state, created_at) VALUES (?, ?, ?, 'waiting', 1)").run(id, run.id, recipient);
  const out = (id: string, state: string) =>
    s.db.prepare("UPDATE team_wakes SET state = ?, message = ?, causes = '[]', sending_at = 2, handed_at = 2 WHERE id = ?").run(state, `m-${id}`, id);
  insert("w-1", "beta:b2");
  assert.throws(() => insert("w-2", "beta:b2"), /UNIQUE/);
  insert("w-other", "alpha:a2");
  out("w-1", "sending");
  insert("w-2", "beta:b2");
  // A second one can't go out while the first is sending, sent, or uncertain and not dismissed.
  assert.throws(() => out("w-2", "sending"), /UNIQUE/);
  s.db.prepare("UPDATE team_wakes SET state = 'sent', sent_at = 3 WHERE id = 'w-1'").run();
  assert.throws(() => out("w-2", "sending"), /UNIQUE/);
  // Only forward: a sent one is never waiting or sending again, and its message never changes.
  assert.throws(() => s.db.prepare("UPDATE team_wakes SET state = 'sending' WHERE id = 'w-1'").run(), /moves only forward/);
  assert.throws(() => s.db.prepare("UPDATE team_wakes SET message = 'm-again' WHERE id = 'w-1'").run(), /sent at most once/);
  assert.throws(() => s.db.prepare("UPDATE team_wakes SET recipient = 'alpha:a1' WHERE id = 'w-1'").run(), /stays with its recipient/);
  // Once it is sent it stays with its run. Only a waiting one may be given to another run, and only to one that hasn't ended.
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const second = s.runs.start(s.ids.P2, { goal: GOAL, leader: (await s.claims.designate(s.ids.P2, "beta:b1", "leader-2")).designation });
  const give = (id: string, to: string) => s.db.prepare("UPDATE team_wakes SET run = ? WHERE id = ?").run(to, id);
  assert.throws(() => give("w-1", second.id), /stays with its run once it is sent/);
  give("w-other", second.id);
  give("w-other", run.id);
  s.runs.stop(second.id);
  assert.throws(() => give("w-other", second.id), /stays with its run once it is sent/);
  // Nor do its causes.
  assert.throws(() => s.db.prepare("UPDATE team_wakes SET causes = '[1]' WHERE id = 'w-1'").run(), /sent at most once/);
  s.db.prepare("UPDATE team_wakes SET state = 'answered', settled_at = 4 WHERE id = 'w-1'").run();
  for (const change of ["state = 'unanswered'", "settled_at = 9", "hold = NULL", "sent_at = 1", "dismissed_at = 9"])
    assert.throws(() => s.db.prepare(`UPDATE team_wakes SET ${change} WHERE id = 'w-1'`).run(), /settled wake-up never changes|moves only forward/);
  out("w-2", "sending");
  s.db.prepare("UPDATE team_wakes SET state = 'uncertain' WHERE id = 'w-2'").run();
  insert("w-3", "beta:b2");
  assert.throws(() => out("w-3", "sending"), /UNIQUE/);
  s.db.prepare("UPDATE team_wakes SET dismissed_at = 5, settled_at = 5 WHERE id = 'w-2'").run();
  out("w-3", "sending");
  assert.throws(() => s.db.prepare("UPDATE team_wakes SET state = 'answered', settled_at = 6 WHERE id = 'w-2'").run(), /settled wake-up never changes/);
  assert.throws(() => s.db.prepare("DELETE FROM team_wakes").run(), /is kept/);
  assert.throws(() => s.db.prepare("DELETE FROM team_wake_causes").run(), /is kept/);
  // A wake-up is recorded waiting, for a run that exists and hasn't ended.
  assert.throws(
    () => s.db.prepare("INSERT INTO team_wakes(id, run, recipient, state, created_at) VALUES ('w-9', 'no-run', 'beta:b1', 'waiting', 1)").run(),
    /hasn't ended/,
  );
  // A leader's reason names no session, and a worker's names one.
  const cause = (recipient: string | null, reason: string) =>
    s.db
      .prepare("INSERT INTO team_wake_causes(run, recipient, reason, subject, state, armed, first_at, at) VALUES (?, ?, ?, 'x', 'waiting', 99, 1, 1)")
      .run(run.id, recipient, reason);
  assert.throws(() => cause("beta:b2", "task-done"), /CHECK/);
  assert.throws(() => cause(null, "task-offered"), /CHECK/);
  assert.deepEqual([...WAKE_HOLDS].sort(), [
    "billing",
    "busy",
    "closed",
    "folder-busy",
    "grouping",
    "low-disk",
    "low-memory",
    "not-permitted",
    "not-ready",
    "outstanding",
    "paused",
    "provider-error",
    "sessions-working",
    "turn-limit",
    "usage-limit",
  ]);
});

// ---- the sender ----

test("the engine's own sender is handed out once, by name, and no request can send as Agent Connector", async () => {
  const s = setup();
  assert.deepEqual([...ENGINE_SENDERS], ["team-wakes", "development"]);
  // setup() took it: nothing else gets one, and there is none for another name.
  assert.throws(() => s.messenger.engineSender("team-wakes"), /already taken/);
  assert.throws(() => s.messenger.engineSender("messenger" as never), /Not one of the engine's own senders/);
  // A request that names the engine as its sender is refused as any unidentified sender is, and nothing is journaled.
  const before = s.count("SELECT COUNT(*) AS n FROM agent_messages");
  for (const from of [
    { kind: "system", component: "team-wakes" },
    { kind: "system", component: "messenger" },
  ] as const) {
    const refused = await s.messenger.send({
      from,
      presenter: "team-wakes",
      idempotencyKey: `sys-${from.component}`,
      to: { agent: "beta", sessionId: "b2" },
      text: wakeText("w-000000000000"),
    });
    assert.deepEqual([refused.state, refused.reason], ["denied", "The sender isn't identified."]);
  }
  assert.equal(s.beta.dispatched.length, 0);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM agent_messages WHERE state NOT IN ('denied', 'failed')"), before);
  // An agent's own message is still from that agent: what it writes can't make it a notice.
  await s.started();
  const own = await s.messenger.send({
    from: A1,
    presenter: "alpha:a1",
    idempotencyKey: "own-1",
    to: { agent: "beta", sessionId: "b2" },
    text: wakeText("w-000000000000"),
  });
  assert.equal(own.state, "queued");
  assert.deepEqual(s.messenger.journal.get(own.id!)!.from.kind, "agent-session");
  assert.match(s.beta.dispatched[0]!.text, /message from another agent/i);
});

// ---- sending ----

test("a run's start asks its leader for a plan: one fixed text with the wake-up's id, one journal entry, one turn, answered by the leader's own list_tasks", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  // Arising wrote a row and nothing else: no wake-up yet, no message, no turn.
  assert.deepEqual([s.count("SELECT COUNT(*) AS n FROM team_wake_causes"), s.count("SELECT COUNT(*) AS n FROM team_wakes"), s.used(run.id)], [1, 0, 0]);
  const cause: WakeCause = { reason: "plan-requested", subject: run.id, task: null, at: run.startedAt };
  assert.deepEqual(s.wakes.unsent(run.id), [{ recipient: "alpha:a1", cause }]);
  await s.tick();
  assert.deepEqual(s.wakes.unsent(run.id), []);
  const [wake] = s.wakes.list({ run: run.id });
  assert.ok(wake?.messageId);
  assert.match(wake.id, /^w-[0-9a-f]{12}$/);
  assert.deepEqual(
    { ...wake, sentAt: null },
    {
      id: wake.id,
      run: run.id,
      recipient: "alpha:a1",
      causes: [cause],
      state: "sent",
      hold: null,
      heldBy: null,
      messageId: wake.messageId,
      createdAt: wake.createdAt,
      sentAt: null,
      settledAt: null,
    },
  );
  // The text is the constant with the id in it, and nothing of the run: not its goal, not a task, not a name.
  assert.equal(WAKE_TEXT.split("{id}").length, 2);
  assert.equal(wakeText(wake.id), `Agent Connector team wake-up ${wake.id}: there is work waiting for this session. Call list_tasks.`);
  const message = s.messenger.journal.get(wake.messageId)!;
  assert.deepEqual(
    [message.text, message.from, message.to, message.state],
    [wakeText(wake.id), { kind: "system", component: "team-wakes" }, { agent: "alpha", sessionId: "a1" }, "queued"],
  );
  // What the session's client is handed: the notice frame around that text, from nobody but Agent Connector, never to wake.
  assert.deepEqual(s.alpha.dispatched, [
    { session: "a1", id: wake.messageId, text: frameNotice({ id: wake.messageId, text: wakeText(wake.id) }), mayWake: false },
  ]);
  const handed = s.alpha.dispatched[0]!.text;
  assert.ok(!handed.includes("zebra") && !handed.includes("importer") && !handed.includes(leader) && !/message from another agent|reply/i.test(handed));
  assert.match(handed, /from Agent Connector itself/);
  // One turn of the run, reserved with the message.
  assert.deepEqual([s.used(run.id), s.count("SELECT COUNT(*) AS n FROM team_turns WHERE message = '" + wake.messageId + "'")], [1, 1]);
  // Nothing more goes while it is out, however many passes run.
  await s.tick();
  await s.tick();
  assert.equal(s.alpha.dispatched.length, 1);
  // Another session's read answers nothing. The leader's own does, and the cause is settled for good.
  await s.read(A2);
  assert.equal(s.wakes.wake(wake.id)!.state, "sent");
  assert.equal((await s.read(A1)).project, s.ids.P1);
  const answered = s.wakes.wake(wake.id)!;
  assert.deepEqual([answered.state, answered.settledAt !== null, answered.causes], ["answered", true, [cause]]);
  await s.tick();
  assert.deepEqual([s.alpha.dispatched.length, s.used(run.id), s.wakes.list().length], [1, 1, 1]);
  assert.equal(needsPlan(s.db, run.id), true);
  assert.deepEqual(LEADER_REASONS, [
    "plan-requested",
    "task-blocked",
    "task-stalled",
    "task-done",
    "plan-decided",
    "coordination-answered",
    "arbitration-answered",
  ]);
  assert.ok(LEADER_REASONS.every((r) => WAKE_REASONS.includes(r)));
});

test("Team off and no run: a pass writes nothing, reads answer nothing, and a delivery is decided as it was", async () => {
  const s = setup();
  const plain = setup({ wakes: false });
  for (const each of [s, plain]) {
    const sent = await each.messenger.send({
      from: A1,
      presenter: "alpha:a1",
      idempotencyKey: "plain-1",
      to: { agent: "beta", sessionId: "b2" },
      text: "hello",
    });
    assert.deepEqual([sent.state, each.beta.dispatched.length, each.beta.dispatched[0]!.mayWake], ["queued", 1, false]);
  }
  assert.equal(s.beta.dispatched[0]!.text.replace(/m-[0-9a-f]{12}/g, "m"), plain.beta.dispatched[0]!.text.replace(/m-[0-9a-f]{12}/g, "m"));
  const journaled = (each: typeof s) =>
    each.db
      .prepare("SELECT from_principal, to_agent, to_session, text, state, reason FROM agent_messages ORDER BY created_at")
      .all()
      .map((r) => ({ ...r }));
  assert.deepEqual(journaled(s), journaled(plain));
  // list_tasks, watched and not: the same answer byte for byte, and the same writes, for a placed session and for one
  // in a project with claims on.
  s.claims.setSettings(s.ids.P1, { mode: "ask" });
  const unwatched = workingStateTools(s.claims).find((t) => t.name === "list_tasks")!;
  for (const principal of [B2, A1, who("beta", "b1", P2)]) {
    const call = (key: string) => ({ principal, idempotencyKey: key, args: {} }) as ToolCall;
    const at = s.written();
    const plainAnswer = JSON.stringify(await unwatched.run(call(`cmp-a-${principal.sessionId}`)));
    const plainWrites = s.written() - at;
    const mid = s.written();
    const watchedAnswer = JSON.stringify(await s.read(principal));
    assert.equal(watchedAnswer, plainAnswer);
    assert.ok(s.written() - mid <= plainWrites, "watching list_tasks writes nothing of its own");
  }
  const before = s.written();
  await s.tick();
  await s.tick();
  s.wakes.reconcile();
  assert.equal(s.written(), before);
  assert.deepEqual(
    [s.wakes.list(), s.count("SELECT COUNT(*) AS n FROM team_wake_causes"), s.count("SELECT COUNT(*) AS n FROM team_turns"), s.changed()],
    [[], 0, 0, 0],
  );
  // Team on with no run is the same.
  s.claims.setSettings(s.ids.P1, { team: "ask" });
  const on = s.written();
  await s.tick();
  assert.equal(s.written(), on);
  // Nothing arises for a run that doesn't exist.
  assert.deepEqual(s.wakes.arise(offer("o1"), "beta:b2", "no-such-run"), { arisen: false, why: "run-ended" });
  assert.equal(s.written(), on);
});

test("with Team off in the project, list_tasks writes nothing about wake-ups; on again, the read answers as before", async () => {
  const s = setup();
  const { run } = await s.started();
  s.alpha.state.next = "uncertain";
  await s.tick();
  assert.equal(s.of("alpha:a1")[0]![0], "uncertain");
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  assert.equal(s.of("beta:b2")[0]![0], "sent");
  s.runs.stop(run.id);
  const all = () =>
    ["team_wakes", "team_wake_causes", "team_wake_attempts"].map((t) =>
      s.db
        .prepare(`SELECT * FROM ${t}`)
        .all()
        .map((r) => ({ ...r })),
    );
  for (const off of [{ team: "off" }, { mode: "off" }] as const) {
    s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
    s.claims.setSettings(s.ids.P1, off);
    const before = all();
    const changed = s.changed();
    // Its answer is whatever it is without wake-ups; a project with agents Off may refuse the call.
    for (const reader of [A1, B2]) await s.read(reader).catch(() => {});
    s.wakes.seen("alpha:a1", { project: s.ids.P1 }, s.wakes.mark());
    assert.deepEqual([all(), s.changed()], [before, changed], JSON.stringify(off));
  }
  // Housekeeping still closes what the ended run left: one nobody answered in time.
  s.time.now += UNANSWERED_MS;
  await s.tick();
  assert.equal(s.of("beta:b2")[0]![0], "unanswered");
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  await s.read(A1);
  assert.equal(s.of("alpha:a1")[0]![0], "answered");
});

test("a wake-up aborted by SQLite reports the cause and leaves no new cause behind", async () => {
  const s = setup();
  const { run } = await s.settled();
  const before = s.wakes.mark();
  s.db.exec("CREATE TRIGGER abort_cause AFTER INSERT ON team_wake_causes BEGIN SELECT RAISE(ROLLBACK, 'cause unavailable'); END");
  assert.throws(() => s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), /cause unavailable/);
  assert.equal(s.db.isTransaction, false);
  assert.equal(s.wakes.mark(), before);
});

test("arise only writes rows, inside the caller's transaction, and says what it is given wrongly", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.db.exec("BEGIN IMMEDIATE");
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), { arisen: true, renewed: false });
  assert.equal(s.db.isTransaction, true);
  s.db.exec("ROLLBACK");
  // The caller's rollback took the cause with it: nothing is sent for an event that never happened.
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length], [[], 0]);
  s.db.exec("BEGIN IMMEDIATE");
  s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id);
  s.db.exec("COMMIT");
  assert.deepEqual([s.count("SELECT COUNT(*) AS n FROM team_wakes WHERE recipient = 'beta:b2'"), s.beta.dispatched.length], [0, 0]);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o1"]]);
  assert.deepEqual(s.wakes.list()[0]!.causes[0]!.task, "t1");
  // A worker's reason names its session, a leader's names none, and a reason is one of the list.
  assert.throws(() => s.wakes.arise(offer("o2"), null, run.id), /names its recipient/);
  assert.throws(() => s.wakes.arise(offer("o2"), "beta", run.id), /names its recipient/);
  assert.throws(() => s.wakes.arise({ reason: "task-done", subject: "t1" }, "alpha:a1", run.id), /follows the run/);
  assert.throws(() => s.wakes.arise({ reason: "task-done", subject: "t1" }, null, run.id, { attempt: "a" }), /attempt/);
  assert.throws(() => s.wakes.arise({ reason: "hello" as never, subject: "t1" }, null, run.id), /Not a wake-up reason/);
  assert.throws(() => s.wakes.arise(offer(""), "beta:b2", run.id), /record it is about/);
  // Each reason's predicate is its owning module's, registered once.
  assert.throws(() => s.wakes.stands.register("task-offered", () => true), /already decided/);
  assert.deepEqual([s.wakes.stands.has("plan-requested"), s.wakes.stands.has("task-stalled")], [true, false]);
});

// ---- never opens, never interrupts ----

test("a busy recipient isn't interrupted: its wake-up waits with `busy` and goes when the turn ends", async () => {
  const s = setup();
  const { run } = await s.started();
  s.alpha.state.turn.a1 = true;
  await s.tick();
  await s.tick();
  assert.deepEqual([s.of("alpha:a1"), s.alpha.dispatched.length, s.used(run.id)], [[["waiting", "busy", `plan-requested:${run.id}`]], 0, 0]);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM agent_messages"), 0);
  s.alpha.state.turn.a1 = false;
  await s.tick();
  assert.deepEqual([s.of("alpha:a1"), s.alpha.dispatched.length, s.used(run.id)], [[["sent", null, `plan-requested:${run.id}`]], 1, 1]);
  // An open turn record says the same where the client can't: the wake-up waits for the record to close.
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.beta.state.turn.b2 = "unknown";
  s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES ('beta:b2', ?)").run(s.time.now);
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length], [[["waiting", "busy", "task-offered:o1"]], 0]);
  s.db.prepare("UPDATE turn_records SET ended_at = ?, ended = 'finished', closed_by = 'log' WHERE session = 'beta:b2'").run(s.time.now + 1);
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length, s.used(run.id)], [[["sent", null, "task-offered:o1"]], 1, 2]);
});

test("a closed recipient is never opened: its wake-up waits with `closed`, and no handoff may wake a session", async () => {
  const s = setup();
  const { run } = await s.settled();
  // A session that isn't there, and one that is there but not open.
  s.wakes.arise(offer("o1"), "beta:b9", run.id);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  s.beta.state.shut.add("b2");
  await s.tick();
  await s.tick();
  assert.deepEqual([s.of("beta:b9"), s.of("beta:b2")], [[["waiting", "closed", "task-offered:o1"]], [["waiting", "closed", "task-offered:o2"]]]);
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [0, 1]);
  // The owner opens them: the wake-ups go on the next pass.
  s.beta.sessions.b9 = own("b9");
  s.beta.state.shut.clear();
  await s.tick();
  assert.deepEqual([s.of("beta:b9")[0]![0], s.of("beta:b2")[0]![0], s.used(run.id)], ["sent", "sent", 3]);
  assert.ok([...s.alpha.dispatched, ...s.beta.dispatched].every((d) => d.mayWake === false));
});

// ---- sent at most once ----

test("an engine that stops right after the send was allowed leaves the wake-up uncertain: never sent again, holding later ones until the owner dismisses it", async () => {
  const dir = mkdtempSync(join(root, "crash-"));
  const file = join(dir, "ledger.db");
  const first = setup({ db: openDb(file) });
  const { run } = await first.started();
  first.alpha.state.next = "hang";
  void first.wakes.tick();
  for (let i = 0; i < 200 && !first.alpha.state.hung; i++) await new Promise((done) => setImmediate(done));
  assert.equal(first.alpha.state.hung, 1);
  // The decision is on disk before the handoff: the journal entry, the turn and the wake-up, together.
  const second = setup({ db: openDb(file), time: first.time });
  const [left] = second.wakes.list();
  assert.deepEqual(
    [left!.state, left!.messageId !== null, second.used(run.id), second.messenger.journal.get(left!.messageId!)!.state],
    ["sending", true, 1, "accepted"],
  );
  // The engine starts again.
  assert.equal(second.wakes.reconcile(), 1);
  assert.equal(second.wakes.wake(left!.id)!.state, "uncertain");
  assert.equal(second.wakes.reconcile(), 0);
  for (let i = 0; i < 3; i++) await second.tick();
  second.messenger.follow();
  await second.tick();
  assert.deepEqual([second.alpha.dispatched.length, second.used(run.id), second.wakes.list().length], [0, 1, 1]);
  // A later event for that session is held, and spends no turn.
  second.wakes.arise({ reason: "review-ready", subject: "p1", task: "t1" }, "alpha:a1", run.id);
  await second.tick();
  assert.deepEqual(second.of("alpha:a1"), [
    ["uncertain", null, `plan-requested:${run.id}`],
    ["waiting", "outstanding", "review-ready:p1"],
  ]);
  assert.deepEqual([second.alpha.dispatched.length, second.used(run.id)], [0, 1]);
  // The owner dismisses it. It is settled as it stands, and the held one goes, with what still stands of the other.
  const dismissed = second.wakes.dismiss(left!.id);
  assert.deepEqual([dismissed.state, dismissed.settledAt !== null], ["uncertain", true]);
  assert.equal(
    code(() => second.wakes.dismiss(left!.id)),
    "wake-not-uncertain",
  );
  assert.equal(
    code(() => second.wakes.dismiss("w-nope")),
    "wake-unknown",
  );
  await second.tick();
  assert.deepEqual(second.of("alpha:a1"), [
    ["uncertain", null, `plan-requested:${run.id}`],
    ["sent", null, `review-ready:p1 plan-requested:${run.id}`],
  ]);
  assert.deepEqual([second.alpha.dispatched.length, second.used(run.id)], [1, 2]);
  assert.equal(
    code(() => second.wakes.dismiss(second.wakes.list()[0]!.id)),
    "wake-not-uncertain",
  );
  second.db.close();
  first.db.close();
});

test("a handoff that hasn't come back holds only its own recipient: another session's wake-up still goes, and the first is never sent twice", async () => {
  const s = setup();
  const { run } = await s.started();
  s.alpha.state.next = "hang";
  void s.wakes.tick();
  for (let i = 0; i < 200 && !s.alpha.state.hung; i++) await new Promise((done) => setImmediate(done));
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  await s.tick();
  assert.deepEqual([s.of("alpha:a1"), s.of("beta:b2")], [[["sending", null, `plan-requested:${run.id}`]], [["sent", null, "task-offered:o1"]]]);
  assert.deepEqual([s.alpha.state.hung, s.beta.dispatched.length, s.used(run.id)], [1, 1, 2]);
  // While it is being handed over it isn't read as left behind by an earlier engine.
  assert.equal(s.wakes.reconcile(), 0);
  // The leader reads its tasks during the handoff. That is kept for when the handoff answers, and settles nothing yet.
  await s.read(A1);
  assert.deepEqual(s.of("alpha:a1"), [["sending", null, `plan-requested:${run.id}`]]);
});

test("an uncertain handoff is never repeated, and holds later wake-ups until the recipient reads its tasks", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.beta.state.next = "uncertain";
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.used(run.id), s.beta.dispatched.length], [[["uncertain", null, "task-offered:o1"]], 2, 1]);
  s.beta.state.next = "queued";
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  s.time.now += UNANSWERED_MS * 3;
  for (let i = 0; i < 3; i++) await s.tick();
  // Time settles nothing here: it may have arrived, so the turn stays used and nothing follows it.
  assert.deepEqual(s.of("beta:b2"), [
    ["uncertain", null, "task-offered:o1"],
    ["waiting", "outstanding", "task-offered:o2"],
  ]);
  assert.deepEqual([s.used(run.id), s.beta.dispatched.length], [2, 1]);
  // The recipient reads its tasks: the uncertain one is answered, and it has now seen the second offer too.
  await s.read(B2);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [
    ["answered", null, "task-offered:o1"],
    ["cancelled", null, ""],
  ]);
  assert.deepEqual([s.used(run.id), s.beta.dispatched.length], [2, 1]);
});

test("a definite refusal never arrived: the turn comes back, and the same causes wait a while before they are tried again", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.beta.state.next = "refused";
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [
    ["refused", null, "task-offered:o1"],
    ["waiting", "not-permitted", "task-offered:o1"],
  ]);
  assert.deepEqual([s.used(run.id), s.beta.dispatched.length], [1, 0]);
  s.beta.state.next = "queued";
  await s.tick();
  await s.tick();
  assert.deepEqual([s.of("beta:b2")[1]![0], s.beta.dispatched.length, s.used(run.id)], ["waiting", 0, 1]);
  s.time.now += REFUSED_RETRY_MS;
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [
    ["refused", null, "task-offered:o1"],
    ["sent", null, "task-offered:o1"],
  ]);
  assert.deepEqual([s.used(run.id), s.beta.dispatched.length], [2, 1]);
});

test("a pause set while the delivery waits is seen at the last look: the wake-up is refused, never uncertain, and its turn comes back", async () => {
  const s = setup();
  const { run } = await s.started();
  // The owner pauses the run after the send was allowed and its turn reserved, while the billing check is waiting.
  s.alpha.state.during = () => {
    assert.deepEqual([s.used(run.id), s.wakes.list()[0]!.state], [1, "sending"]);
    s.runs.pause(run.id);
  };
  await s.tick();
  s.alpha.state.during = null;
  assert.deepEqual(s.of("alpha:a1")[0], ["refused", null, `plan-requested:${run.id}`]);
  assert.deepEqual([s.alpha.dispatched.length, s.used(run.id), s.count("SELECT COUNT(*) AS n FROM team_wakes WHERE state = 'uncertain'")], [0, 0, 0]);
  assert.equal(s.messenger.journal.get(s.wakes.list().at(-1)!.messageId!)!.state, "failed");
  // The request waits again, and says why: the run is paused.
  await s.tick();
  assert.deepEqual(s.of("alpha:a1")[1], ["waiting", "paused", `plan-requested:${run.id}`]);
  s.runs.resume(run.id);
  s.time.now += REFUSED_RETRY_MS;
  await s.tick();
  assert.deepEqual([s.of("alpha:a1")[1], s.alpha.dispatched.length, s.used(run.id)], [["sent", null, `plan-requested:${run.id}`], 1, 1]);
  // Pause all, the same way.
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.beta.state.during = () => s.runs.pauseAll();
  await s.tick();
  s.beta.state.during = null;
  assert.deepEqual([s.of("beta:b2")[0], s.beta.dispatched.length, s.used(run.id)], [["refused", null, "task-offered:o1"], 0, 1]);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wakes WHERE state = 'uncertain'"), 0);
});

test("what the pass read before it waited is read again in the deciding transaction: a turn that began, a pause, or a session placed elsewhere holds the wake-up", async () => {
  const s = setup();
  const { run } = await s.settled();
  const eligibility = s.beta.integration.sessions!.eligibility;
  /** Runs `change` while the messenger looks the session up: after the pass's own checks, before the decision. */
  const meanwhile = (change: () => void) => {
    let looked = 0;
    s.beta.integration.sessions!.eligibility = async (id) => {
      if (++looked === 2) change();
      return eligibility(id);
    };
  };
  const state = async () => {
    await s.tick();
    s.beta.integration.sessions!.eligibility = eligibility;
    return [s.of("beta:b2").at(-1), s.beta.dispatched.length, s.used(run.id), s.count("SELECT COUNT(*) AS n FROM agent_messages")];
  };
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  // The session's turn began.
  meanwhile(() => s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES ('beta:b2', ?)").run(s.time.now));
  assert.deepEqual(await state(), [["waiting", "busy", "task-offered:o1"], 0, 1, 1]);
  s.db.prepare("UPDATE turn_records SET ended_at = ?, ended = 'finished', closed_by = 'log' WHERE session = 'beta:b2'").run(s.time.now + 1);
  // The owner paused the run.
  meanwhile(() => s.runs.pause(run.id));
  assert.deepEqual(await state(), [["waiting", "paused", "task-offered:o1"], 0, 1, 1]);
  s.runs.resume(run.id);
  // The machine got busy.
  meanwhile(() => (s.readings.workingSessions = TEAM_DEFAULTS.workingSessions));
  assert.deepEqual(await state(), [["waiting", "sessions-working", "task-offered:o1"], 0, 1, 1]);
  s.readings.workingSessions = 0;
  // The run ended.
  const other = setup();
  const started = await other.settled();
  other.wakes.arise(offer("o1"), "beta:b2", started.run.id);
  const lookup = other.beta.integration.sessions!.eligibility;
  let looked = 0;
  other.beta.integration.sessions!.eligibility = async (id) => {
    if (++looked === 2) other.runs.stop(started.run.id);
    return lookup(id);
  };
  await other.tick();
  assert.deepEqual([other.of("beta:b2"), other.beta.dispatched.length, other.used(started.run.id)], [[["cancelled", null, ""]], 0, 1]);
  // The session is now placed in another project: no turn of this run would pay for the wake-up, so it isn't sent,
  // and nothing of the attempt is left in the journal.
  meanwhile(() => (s.beta.sessions.b2 = P2));
  assert.deepEqual(await state(), [["waiting", "not-permitted", "task-offered:o1"], 0, 1, 1]);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), 1);
  s.beta.sessions.b2 = own("b2");
  assert.deepEqual(await state(), [["sent", null, "task-offered:o1"], 1, 2, 2]);
});

test("a sent wake-up nobody answers is unanswered after the time limit, and what waited behind it then goes", async () => {
  const s = setup();
  const { run } = await s.started();
  await s.tick();
  s.wakes.arise({ reason: "review-ready", subject: "p1" }, "alpha:a1", run.id);
  await s.tick();
  assert.deepEqual(s.of("alpha:a1"), [
    ["sent", null, `plan-requested:${run.id}`],
    ["waiting", "outstanding", "review-ready:p1"],
  ]);
  assert.deepEqual([s.used(run.id), s.alpha.dispatched.length], [1, 1]);
  s.time.now += UNANSWERED_MS - 5_000;
  await s.tick();
  assert.equal(s.of("alpha:a1")[0]![0], "sent");
  s.time.now += 5_000;
  await s.tick();
  assert.deepEqual(s.of("alpha:a1"), [
    ["unanswered", null, `plan-requested:${run.id}`],
    ["sent", null, "review-ready:p1"],
  ]);
  assert.deepEqual([s.used(run.id), s.alpha.dispatched.length], [2, 2]);
  assert.equal(UNANSWERED_MS, 30 * 60_000);
  // The unanswered request isn't repeated: it cost a turn, and nothing new has happened.
  s.time.now += UNANSWERED_MS;
  await s.tick();
  assert.deepEqual([s.used(run.id), s.alpha.dispatched.length], [2, 2]);
});

// ---- holds ----

test("a run's pause and Pause all hold wake-ups, and they go after the owner resumes", async () => {
  const s = setup();
  const { run } = await s.started();
  s.runs.pause(run.id);
  // Paused is said before busy: the fixed order of holds.
  s.alpha.state.turn.a1 = true;
  await s.tick();
  assert.deepEqual([s.of("alpha:a1"), s.alpha.dispatched.length, s.used(run.id)], [[["waiting", "paused", `plan-requested:${run.id}`]], 0, 0]);
  s.alpha.state.turn.a1 = false;
  await s.tick();
  assert.equal(s.of("alpha:a1")[0]![1], "paused");
  s.runs.resume(run.id);
  s.runs.pauseAll();
  await s.tick();
  assert.deepEqual([s.of("alpha:a1")[0]![1], s.alpha.dispatched.length, s.count("SELECT COUNT(*) AS n FROM agent_messages")], ["paused", 0, 0]);
  s.runs.resumeAll();
  await s.tick();
  assert.deepEqual([s.of("alpha:a1"), s.alpha.dispatched.length, s.used(run.id)], [[["sent", null, `plan-requested:${run.id}`]], 1, 1]);
});

test("at the turn limit a wake-up waits with `turn-limit` and spends nothing; it goes when the owner raises the limit", async () => {
  const s = setup();
  const { run } = await s.settled(1);
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length, s.used(run.id)], [[["waiting", "turn-limit", "task-offered:o1"]], 0, 1]);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM agent_messages"), 1);
  s.runs.setLimit(run.id, 2);
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length, s.used(run.id)], [[["sent", null, "task-offered:o1"]], 1, 2]);
});

test("the owner's own limits decide how many sessions may work, how much memory must be free and how long the leader's events gather", async () => {
  const s = setup({ limits: () => ({ workingSessions: 2, freeMemoryMb: 500, leaderDigestMs: 5_000 }) });
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  const hold = async () => {
    await s.tick();
    return s.of("beta:b2").at(-1)!.slice(0, 2);
  };
  Object.assign(s.readings, { workingSessions: 2, freeMemoryMb: 500 });
  assert.deepEqual(await hold(), ["waiting", "sessions-working"]);
  Object.assign(s.readings, { workingSessions: 1, freeMemoryMb: 499 });
  assert.deepEqual(await hold(), ["waiting", "low-memory"]);
  s.readings.freeMemoryMb = 500;
  assert.deepEqual(await hold(), ["sent", null]);
  s.readings.workingSessions = 0;
  s.wakes.arise({ reason: "task-done", subject: "t1", task: "t1" }, null, run.id);
  await s.tick();
  assert.deepEqual(s.of("alpha:a1").at(-1)!.slice(0, 2), ["waiting", "grouping"]);
  s.time.now += 5_000;
  await s.tick();
  assert.deepEqual(s.of("alpha:a1").at(-1)!.slice(0, 2), ["sent", null]);
});

test("the owner's settings are read from the environment: whole numbers in range, today's values without one, and a bad value is logged and changes nothing", () => {
  const read = (env: Record<string, string>) => {
    const said: string[] = [];
    return { limits: teamLimits(env, (line) => said.push(line)), said };
  };
  const [SESSIONS, MEMORY, DISK, DIGEST] = [
    "AGENT_CONNECTOR_TEAM_WORKING_SESSIONS",
    "AGENT_CONNECTOR_TEAM_FREE_MEMORY_MB",
    "AGENT_CONNECTOR_TEAM_FREE_DISK_MB",
    "AGENT_CONNECTOR_TEAM_DIGEST_SECONDS",
  ];
  const usual = { workingSessions: 4, freeMemoryMb: 2048, freeDiskMb: 2048, leaderDigestMs: 60_000 };
  assert.deepEqual(read({}), { limits: usual, said: [] });
  assert.deepEqual(read({ [SESSIONS]: "8", [MEMORY]: " 512 ", [DISK]: "4096", [DIGEST]: "0" }), {
    limits: { workingSessions: 8, freeMemoryMb: 512, freeDiskMb: 4096, leaderDigestMs: 0 },
    said: [],
  });
  assert.deepEqual(read({ [SESSIONS]: "1", [MEMORY]: "0", [DISK]: "0", [DIGEST]: "3600" }).limits, {
    workingSessions: 1,
    freeMemoryMb: 0,
    freeDiskMb: 0,
    leaderDigestMs: 3_600_000,
  });
  for (const [name, bad] of [
    ...["0", "101", "four", "", " ", "4.5", "-1", "1e1", "0x4", "Infinity"].map((v) => [SESSIONS, v]),
    ...["-1", "1048577", "2GB", "NaN"].map((v) => [MEMORY, v]),
    ...["-1", "3601", "1m"].map((v) => [DIGEST, v]),
  ] as Array<[string, string]>) {
    const { limits, said } = read({ [name]: bad });
    assert.deepEqual([limits, said.length], [usual, 1], `${name}=${bad}`);
    assert.match(said[0]!, new RegExp(`^${name} `));
  }
});

test("too many sessions working, low memory, billing and access each hold a wake-up with their own reason", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  const hold = async () => {
    await s.tick();
    return [s.of("beta:b2").at(-1)![1], s.beta.dispatched.length, s.used(run.id)];
  };
  s.readings.workingSessions = TEAM_DEFAULTS.workingSessions;
  assert.deepEqual(await hold(), ["sessions-working", 0, 1]);
  s.readings.workingSessions = 0;
  s.readings.freeMemoryMb = TEAM_DEFAULTS.freeMemoryMb - 1;
  assert.deepEqual(await hold(), ["low-memory", 0, 1]);
  s.readings.freeMemoryMb = 100_000;
  // Subscription Only with nothing left: the provider's deliveries would be refused, and the owner can read that
  // before a run starts.
  assert.deepEqual(s.wakes.billing(), [
    { agent: "alpha", name: "alpha", refuses: null },
    { agent: "beta", name: "beta", refuses: null },
  ]);
  s.beta.state.blocked = "Subscription Only: this provider's plan is used up.";
  assert.deepEqual(s.wakes.billing()[1], { agent: "beta", name: "beta", refuses: "Subscription Only: this provider's plan is used up." });
  assert.deepEqual(await hold(), ["billing", 0, 1]);
  s.beta.state.blocked = undefined;
  // The recipient's access to Agent Connector is revoked.
  s.access.revoke({ kind: "session", agent: "beta", sessionId: "b2" });
  assert.deepEqual(await hold(), ["not-permitted", 0, 1]);
  s.access.restore({ kind: "session", agent: "beta", sessionId: "b2" });
  // Messaging is switched off: the messenger's own guard holds it, and nothing is journaled.
  s.policy.enabled = false;
  assert.deepEqual(await hold(), ["not-permitted", 0, 1]);
  s.policy.enabled = true;
  assert.equal(s.count("SELECT COUNT(*) AS n FROM agent_messages"), 1);
  assert.deepEqual(await hold(), [null, 1, 2]);
  assert.equal(s.of("beta:b2")[0]![0], "sent");
  // A session placed in another project is never woken for this run.
  s.wakes.arise(offer("o2"), "beta:b1", run.id);
  await s.tick();
  assert.deepEqual([s.of("beta:b1"), s.beta.dispatched.length], [[["waiting", "not-permitted", "task-offered:o2"]], 1]);
});

test("the limit on working sessions holds across one pass: a wake-up already allowed counts until its session is seen working, then as that", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.readings.workingSessions = null;
  const names = ["b2", "b3", "b4", "b5", "b6", "b7"];
  for (const name of names) {
    s.beta.sessions[name] = own(name);
    s.wakes.arise(offer(`for-${name}`), `beta:${name}`, run.id);
  }
  // Each in a folder of its own.
  const begin = (session: string) =>
    s.db.prepare("INSERT INTO turn_records(session, started_at, folder) VALUES (?, ?, ?)").run(session, ++s.time.now, own(session.split(":")[1]!));
  const end = (session: string) =>
    s.db
      .prepare("UPDATE turn_records SET ended_at = ?, ended = 'finished', closed_by = 'log' WHERE session = ? AND ended_at IS NULL")
      .run(++s.time.now, session);
  const now = () => names.map((name) => s.of(`beta:${name}`).at(-1)!.slice(0, 2).join(" ").trim());
  const held = "waiting sessions-working";
  assert.equal(TEAM_DEFAULTS.workingSessions, 4);
  // One session is working already, so one pass allows three more, whatever it read when it began.
  begin("codex:someone");
  await s.tick();
  assert.deepEqual([now(), s.beta.dispatched.length, s.used(run.id)], [["sent", "sent", "sent", held, held, held], 3, 4]);
  // Nor does the next pass, though none of the three has begun its turn.
  await s.tick();
  assert.equal(s.beta.dispatched.length, 3);
  // One begins: it is counted as working now, not twice and not less.
  begin("beta:b2");
  await s.tick();
  assert.equal(s.beta.dispatched.length, 3);
  // It ends without reading its tasks. It isn't working and is no longer awaited, so one more goes.
  end("beta:b2");
  await s.tick();
  assert.deepEqual([now(), s.beta.dispatched.length], [["sent", "sent", "sent", "sent", held, held], 4]);
  // One reads its tasks: answered, and its place is free.
  s.beta.state.next = "uncertain";
  await s.read(who("beta", "b3", P1));
  await s.tick();
  assert.deepEqual([now(), s.beta.dispatched.length], [["sent", "answered", "sent", "sent", "uncertain", held], 5]);
  // One that may have arrived may be about to work, so it counts too. It doesn't for good: after the time an answer
  // may take it holds only its own session's later wake-ups, as before.
  s.beta.state.next = "queued";
  await s.read(who("beta", "b4", P1));
  await s.read(who("beta", "b5", P1));
  for (const session of ["codex:x", "codex:y"]) begin(session);
  await s.tick();
  assert.deepEqual([now().slice(4), s.beta.dispatched.length], [["uncertain", held], 5]);
  s.time.now += UNANSWERED_MS;
  await s.tick();
  assert.deepEqual([now().slice(4), s.beta.dispatched.length], [["uncertain", "sent"], 6]);
});

test("with three sessions working and a limit of four, one pass sends exactly one more, however many wait", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.readings.workingSessions = null;
  for (const name of ["x", "y", "z"])
    s.db.prepare("INSERT INTO turn_records(session, started_at, folder) VALUES (?, ?, ?)").run(`codex:${name}`, ++s.time.now, own(name));
  for (const name of ["b2", "b3", "b4", "b5", "b6"]) {
    s.beta.sessions[name] = own(name);
    s.wakes.arise(offer(`for-${name}`), `beta:${name}`, run.id);
  }
  await s.tick();
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [1, 2]);
  for (let i = 0; i < 3; i++) await s.tick();
  assert.equal(s.beta.dispatched.length, 1);
});

test("a session whose client is known not to have listed the tools isn't woken: its wake-up waits with `not-ready` and goes once it has", async () => {
  const readiness = new Readiness();
  const names = ["whoami", "list_tasks"];
  const catalog = names.map((name) => ({ name, description: name, inputSchema: {}, requiredTrust: "routing" as const }));
  const deps = {
    grants: new Grants(),
    access: null as unknown as AgentAccess,
    integrations: null as unknown as Integrations,
    readiness,
    catalog: () => catalog,
  };
  const s = setup({ readiness: (sessions) => readinessOf(deps, sessions) });
  Object.assign(deps, { access: s.access, integrations: s.integrations });
  // One relay per session, as Claude Code has: the environment names the session, and the resolver ties the relay to it.
  s.beta.integration.identity = {
    resolve: async (c) => ({ ok: true, principal: who("beta", c.envSessionId!, P1), anchor: {} }),
    stillMatches: async () => true,
    grantContextKey: () => "beta",
  };
  const says = async (session: string, phase: "started" | "initialized" | "listed", tools: string[] | null = null) => {
    const report = {
      integration: "beta",
      relayId: `relay-${session}`,
      phase,
      client: null,
      tools,
      catalog: tools && catalogDigest(catalog),
      envSessionId: session,
    };
    const record = readiness.report(report, "beta");
    assert.ok(record);
    await readiness.attribute(record, s.beta.integration, { integration: "beta", envSessionId: session }, () => {});
  };
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  const now = () => [s.of("beta:b2").at(-1)!.slice(0, 2), s.beta.dispatched.length, s.used(run.id)];
  // Its relay started and its client hasn't finished connecting; then it connected and hasn't listed the tools; then
  // the list it was given didn't have list_tasks. Each is known, so nothing is sent and no turn is spent.
  await says("b2", "started");
  await s.tick();
  assert.deepEqual(now(), [["waiting", "not-ready"], 0, 1]);
  await says("b2", "initialized");
  await s.tick();
  assert.deepEqual(now(), [["waiting", "not-ready"], 0, 1]);
  await says("b2", "listed", ["whoami"]);
  await s.tick();
  assert.deepEqual(now(), [["waiting", "not-ready"], 0, 1]);
  // It lists them all, and the wake-up goes.
  await says("b2", "listed", names);
  await s.tick();
  assert.deepEqual(now(), [["sent", null], 1, 2]);
});

test("where a client's tools can't be known, its session is woken: no relay, a relay tied to no session, or a reading that fails", async () => {
  for (const each of ["nothing reported", "shared relay", "fails", "not wired"] as const) {
    const readiness = new Readiness();
    const deps = { grants: new Grants(), access: null as unknown as AgentAccess, integrations: null as unknown as Integrations, readiness, catalog: () => [] };
    const s = setup(
      each === "not wired"
        ? {}
        : {
            readiness: async (sessions) => {
              if (each === "fails") throw new Error("later");
              return readinessOf(deps, sessions);
            },
          },
    );
    Object.assign(deps, { access: s.access, integrations: s.integrations });
    if (each === "shared relay")
      readiness.report({ integration: "beta", relayId: "shared", phase: "initialized", client: null, tools: null, catalog: null, envSessionId: null });
    const { run } = await s.settled();
    s.wakes.arise(offer("o1"), "beta:b2", run.id);
    await s.tick();
    assert.deepEqual([s.of("beta:b2"), s.used(run.id)], [[["sent", null, "task-offered:o1"]], 2], each);
  }
});

test("a reason nobody decides never sends: its cause waits, and the causes beside it go without it", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise({ reason: "plan-decided", subject: "plan-1" }, null, run.id);
  s.time.now += TEAM_DEFAULTS.leaderDigestMs * 2;
  await s.tick();
  assert.deepEqual([s.of("alpha:a1").at(-1), s.alpha.dispatched.length], [["waiting", "not-permitted", "plan-decided:plan-1"], 1]);
  s.wakes.arise({ reason: "review-ready", subject: "p1" }, "alpha:a1", run.id);
  await s.tick();
  await s.tick();
  // The review request went by itself. The undecided cause is still waiting, behind it: that is the first hold there is.
  assert.deepEqual(s.of("alpha:a1").slice(1), [
    ["sent", null, "review-ready:p1"],
    ["waiting", "outstanding", "plan-decided:plan-1"],
  ]);
  await s.read(A1);
  await s.tick();
  assert.deepEqual(s.of("alpha:a1").at(-1), ["waiting", "not-permitted", "plan-decided:plan-1"]);
  assert.deepEqual([s.alpha.dispatched.length, s.used(run.id)], [2, 2]);
});

// ---- causes ----

test("two causes, one withdrawn: the other still sends, and the wake-up is cancelled only when none remain", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.beta.state.turn.b2 = true;
  s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id);
  s.wakes.arise(offer("o2", "t2"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["waiting", "busy", "task-offered:o1 task-offered:o2"]]);
  // The first offer is withdrawn while its worker is busy.
  s.gone.add("o1");
  s.beta.state.turn.b2 = false;
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o2"]]);
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [1, 2]);
  assert.deepEqual(
    s.db
      .prepare("SELECT subject, state, why FROM team_wake_causes WHERE recipient = 'beta:b2' ORDER BY seq")
      .all()
      .map((r) => ({ ...r })),
    [
      { subject: "o1", state: "dropped", why: "gone" },
      { subject: "o2", state: "sent", why: null },
    ],
  );
  await s.read(B2);
  // Both withdrawn: nothing is sent, and the wake-up is cancelled.
  s.beta.state.turn.b2 = true;
  s.wakes.arise(offer("o3"), "beta:b2", run.id);
  s.wakes.arise(offer("o4"), "beta:b2", run.id);
  await s.tick();
  s.gone.add("o3");
  await s.tick();
  assert.deepEqual(s.of("beta:b2").at(-1), ["waiting", "busy", "task-offered:o4"]);
  s.gone.add("o4");
  s.beta.state.turn.b2 = false;
  await s.tick();
  assert.deepEqual([s.of("beta:b2").at(-1), s.beta.dispatched.length, s.used(run.id)], [["cancelled", null, ""], 1, 2]);
});

test("a cause withdrawn between the last pass and the send is dropped in the deciding transaction", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  // The offer goes away while the session is being looked up, after the pass read it as standing.
  const eligibility = s.beta.integration.sessions!.eligibility;
  let looked = 0;
  s.beta.integration.sessions!.eligibility = async (id) => {
    if (++looked === 2) s.gone.add("o1");
    return eligibility(id);
  };
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o2"]]);
  assert.equal(s.wakes.list()[0]!.causes.length, 1);
});

test("an event that arrives while a wake-up is out is held and spends no turn; the recipient's read settles both", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  s.wakes.arise({ reason: "changes-requested", subject: "v1", task: "t1" }, "beta:b2", run.id);
  for (let i = 0; i < 3; i++) await s.tick();
  assert.deepEqual(s.of("beta:b2"), [
    ["sent", null, "task-offered:o1"],
    ["waiting", "outstanding", "task-offered:o2 changes-requested:v1"],
  ]);
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [1, 2]);
  // list_tasks shows the recipient all of it: the first is answered, and the waiting causes are dropped as seen.
  await s.read(B2);
  assert.deepEqual(s.of("beta:b2"), [
    ["answered", null, "task-offered:o1"],
    ["cancelled", null, ""],
  ]);
  await s.tick();
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [1, 2]);
  assert.deepEqual(
    s.db
      .prepare("SELECT subject, state FROM team_wake_causes WHERE recipient = 'beta:b2' ORDER BY seq")
      .all()
      .map((r) => ({ ...r })),
    [
      { subject: "o1", state: "seen" },
      { subject: "o2", state: "seen" },
      { subject: "v1", state: "seen" },
    ],
  );
  // A cause that arises during a read wasn't shown by it: it keeps waiting, and is sent.
  const mark = s.wakes.mark();
  s.wakes.arise(offer("o3"), "beta:b2", run.id);
  s.wakes.seen("beta:b2", { project: s.ids.P1 }, mark);
  await s.tick();
  assert.deepEqual(s.of("beta:b2").at(-1), ["sent", null, "task-offered:o3"]);
  // That wake-up went for a cause the earlier read never showed: a read that began before the cause arose doesn't answer it.
  s.wakes.seen("beta:b2", { project: s.ids.P1 }, mark);
  assert.equal(s.of("beta:b2").at(-1)![0], "sent");
  // A read of a project with Team off writes nothing about wake-ups, whoever's they are.
  s.wakes.seen("beta:b2", { project: s.ids.P2 }, s.wakes.mark());
  assert.equal(s.of("beta:b2").at(-1)![0], "sent");
  // With Team on there, it answers the wake-up, since the session is awake and reading, and settles no cause here:
  // that answer didn't show this project's work.
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  s.wakes.seen("beta:b2", { project: s.ids.P2 }, s.wakes.mark());
  assert.equal(s.of("beta:b2").at(-1)![0], "answered");
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wake_causes WHERE subject = 'o3' AND state = 'sent'"), 1);
});

test("only the recipient's own refused attempt renews a cause, once per attempt: no other session's actions ever wake it again", async () => {
  const s = setup();
  const { run } = await s.settled();
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), { arisen: true, renewed: false });
  // While it waits or is out, the same event again is no second cause.
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), { arisen: false, why: "repeat" });
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id, { attempt: "early" }), { arisen: false, why: "standing" });
  await s.tick();
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id, { attempt: "early" }), { arisen: false, why: "standing" });
  await s.read(B2);
  assert.deepEqual([s.of("beta:b2"), s.used(run.id)], [[["answered", null, "task-offered:o1"]], 2]);
  // A third party acts on the same record three times over. None of it is a cause for this recipient.
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), { arisen: false, why: "repeat" });
    await s.tick();
  }
  assert.deepEqual([s.of("beta:b2").length, s.beta.dispatched.length, s.used(run.id)], [1, 1, 2]);
  // The recipient itself tried to take the work and had no room. When room returns, that attempt renews the cause: once.
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id, { attempt: "att-1" }), { arisen: true, renewed: true });
  await s.tick();
  assert.deepEqual(
    [s.of("beta:b2"), s.beta.dispatched.length, s.used(run.id)],
    [
      [
        ["answered", null, "task-offered:o1"],
        ["sent", null, "task-offered:o1"],
      ],
      2,
      3,
    ],
  );
  await s.read(B2);
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id, { attempt: "att-1" }), { arisen: false, why: "attempt-used" });
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), { arisen: false, why: "repeat" });
  await s.tick();
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [2, 3]);
  // Storage holds it whatever writes: a seen cause doesn't wait again without a recorded attempt of its own, and
  // an attempt is used once.
  const seq = Number((s.db.prepare("SELECT seq FROM team_wake_causes WHERE subject = 'o1'").get() as { seq: number }).seq);
  const renew = (attempt: string | null, raised: number) =>
    s.db
      .prepare("UPDATE team_wake_causes SET state = 'waiting', wake = NULL, settled_at = NULL, attempt = ?, raised = ? WHERE seq = ?")
      .run(attempt, raised, seq);
  assert.throws(() => renew(null, 3), /renewed only by what its recipient itself did/);
  assert.throws(() => renew("att-1", 3), /renewed only by what its recipient itself did/);
  assert.throws(() => renew("never-recorded", 3), /renewed only by what its recipient itself did/);
  assert.throws(() => s.db.prepare("UPDATE team_wake_attempts SET raised = 3").run(), /never changes/);
  assert.throws(() => s.db.prepare("DELETE FROM team_wake_attempts").run(), /is kept/);
  // A new attempt of the recipient's own renews it again.
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id, { attempt: "att-2" }), { arisen: true, renewed: true });
  await s.tick();
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [3, 4]);
});

// ---- the leader ----

test("the leader's blocked and finished events are gathered into one wake-up, and the gathering survives a restart", async () => {
  const dir = mkdtempSync(join(root, "grouping-"));
  const file = join(dir, "ledger.db");
  const first = setup({ db: openDb(file) });
  const { run } = await first.settled();
  first.wakes.arise({ reason: "task-done", subject: "t1", task: "t1" }, null, run.id);
  await first.tick();
  assert.deepEqual(first.of("alpha:a1").at(-1), ["waiting", "grouping", "task-done:t1"]);
  first.time.now += 30_000;
  first.wakes.arise({ reason: "task-blocked", subject: "c2", task: "t2" }, null, run.id);
  await first.tick();
  assert.deepEqual([first.of("alpha:a1").at(-1), first.alpha.dispatched.length], [["waiting", "grouping", "task-done:t1 task-blocked:c2"], 1]);
  first.db.close();

  // The engine restarts in the middle: the causes and their times are in the ledger.
  const second = setup({ db: openDb(file), time: first.time });
  assert.equal(second.wakes.reconcile(), 0);
  second.time.now += 20_000;
  await second.tick();
  assert.deepEqual([second.of("alpha:a1").at(-1), second.alpha.dispatched.length], [["waiting", "grouping", "task-done:t1 task-blocked:c2"], 0]);
  second.time.now += TEAM_DEFAULTS.leaderDigestMs - 50_000;
  await second.tick();
  // One wake-up for both, one turn.
  assert.deepEqual([second.of("alpha:a1").at(-1), second.alpha.dispatched.length, second.used(run.id)], [["sent", null, "task-done:t1 task-blocked:c2"], 1, 2]);
  assert.equal(TEAM_DEFAULTS.leaderDigestMs, 60_000);
  second.db.close();
});

test("removing the leader's role while its wake-up waits cancels it; the run still asks the leader the owner names next", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  s.alpha.state.turn.a1 = true;
  await s.tick();
  const [waiting] = s.wakes.list();
  assert.deepEqual([waiting!.state, waiting!.hold], ["waiting", "busy"]);
  // Removed: in that statement the wake-up holds nothing and is cancelled. The request stays with the run.
  s.claims.removeDesignation(leader);
  assert.deepEqual([s.wakes.wake(waiting!.id)!.state, s.wakes.wake(waiting!.id)!.causes, s.runs.run(run.id)!.leader], ["cancelled", [], null]);
  assert.deepEqual(
    s.wakes.unsent(run.id).map((u) => `${u.recipient}:${u.cause.reason}`),
    ["null:plan-requested"],
  );
  s.alpha.state.turn.a1 = false;
  await s.tick();
  assert.deepEqual([s.alpha.dispatched.length, s.used(run.id), s.wakes.list().length], [0, 0, 1]);
  // The owner names another leader: the same request, for that session.
  const next = (await s.claims.designate(s.ids.P1, "alpha:a2", "leader-2")).designation;
  s.runs.setLeader(run.id, next);
  assert.deepEqual(
    s.wakes.unsent(run.id).map((u) => `${u.recipient}:${u.cause.reason}`),
    ["alpha:a2:plan-requested"],
  );
  await s.tick();
  assert.deepEqual(s.wakes.unsent(run.id), []);
  assert.deepEqual([s.of("alpha:a2"), s.alpha.dispatched.map((d) => d.session), s.used(run.id)], [[["sent", null, `plan-requested:${run.id}`]], ["a2"], 1]);
});

test("a leader replaced with mixed causes: the leader's own pass to the new leader, and the review it was asked for stays with it", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  s.alpha.state.turn.a1 = true;
  s.wakes.arise({ reason: "review-ready", subject: "p1", task: "t1" }, "alpha:a1", run.id);
  s.wakes.arise({ reason: "task-done", subject: "t0", task: "t0" }, null, run.id);
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.beta.state.turn.b2 = true;
  await s.tick();
  const [mine] = s.wakes.list().filter((w) => w.recipient === "alpha:a1");
  assert.deepEqual(s.of("alpha:a1"), [["waiting", "busy", `plan-requested:${run.id} review-ready:p1 task-done:t0`]]);
  // The owner replaces the leader. In that decision the leader's own causes leave a1's wake-up.
  const replaced = await s.claims.designate(s.ids.P1, "alpha:a2", "leader-2");
  assert.deepEqual(replaced.replaced, [leader]);
  assert.deepEqual(s.of("alpha:a1"), [["waiting", "busy", "review-ready:p1"]]);
  await s.tick();
  // The new leader is asked for the plan and told of the finished task, at once: a plan request isn't gathered.
  assert.deepEqual(s.of("alpha:a2"), [["sent", null, `plan-requested:${run.id} task-done:t0`]]);
  assert.deepEqual([s.of("alpha:a1"), s.of("beta:b2")], [[["waiting", "busy", "review-ready:p1"]], [["waiting", "busy", "task-offered:o1"]]]);
  s.alpha.state.turn.a1 = false;
  await s.tick();
  // The earlier leader is still a reviewer: its own wake-up, the same one, goes for the review alone.
  assert.deepEqual([s.of("alpha:a1"), s.wakes.wake(mine!.id)!.state], [[["sent", null, "review-ready:p1"]], "sent"]);
  assert.deepEqual([s.alpha.dispatched.map((d) => d.session), s.used(run.id)], [["a2", "a1"], 2]);
  // The earlier leader's read answers its own wake-up and settles nothing of the new leader's.
  await s.read(A1);
  assert.deepEqual([s.of("alpha:a1")[0]![0], s.of("alpha:a2")[0]![0]], ["answered", "sent"]);
});

test("a plan request sent to a leader that was then replaced is asked of the new leader, and one the new leader read isn't asked again", async () => {
  const s = setup({ showsPlan: true });
  const { run } = await s.started();
  await s.tick();
  assert.deepEqual(s.of("alpha:a1"), [["sent", null, `plan-requested:${run.id}`]]);
  const second = (await s.claims.designate(s.ids.P1, "alpha:a2", "leader-2")).designation;
  assert.equal(s.runs.run(run.id)!.leader, second);
  await s.tick();
  assert.deepEqual([s.of("alpha:a2"), s.used(run.id)], [[["sent", null, `plan-requested:${run.id}`]], 2]);
  await s.read(A2);
  // The same designation named again changes nothing, and the request it read doesn't come back.
  s.runs.setLeader(run.id, second);
  assert.deepEqual(s.wakes.arise({ reason: "plan-requested", subject: run.id }, null, run.id), { arisen: false, why: "repeat" });
  await s.tick();
  assert.deepEqual([s.alpha.dispatched.length, s.used(run.id)], [2, 2]);
  // Storage: a leader's cause its leader has seen waits again only for another leader.
  assert.throws(
    () =>
      s.db
        .prepare("UPDATE team_wake_causes SET state = 'waiting', wake = NULL, leader = NULL, settled_at = NULL WHERE run = ? AND recipient IS NULL")
        .run(run.id),
    /renewed only by what its recipient itself did/,
  );
});

test("a run that ends sends nothing more: what waited is cancelled in that statement, and nothing arises for it afterwards", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.beta.state.turn.b2 = true;
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.wakes.arise({ reason: "task-done", subject: "t1" }, null, run.id);
  s.wakes.arise({ reason: "review-ready", subject: "p1" }, "alpha:a2", run.id);
  await s.tick();
  assert.deepEqual([s.of("beta:b2")[0]![0], s.of("alpha:a1").at(-1)![1], s.of("alpha:a2")[0]![0]], ["waiting", "grouping", "sent"]);
  s.runs.stop(run.id);
  assert.deepEqual([s.of("beta:b2"), s.of("alpha:a1").at(-1)], [[["cancelled", null, ""]], ["cancelled", null, ""]]);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wake_causes WHERE state = 'waiting'"), 0);
  s.beta.state.turn.b2 = false;
  s.time.now += TEAM_DEFAULTS.leaderDigestMs * 2;
  const dispatched = s.alpha.dispatched.length;
  await s.tick();
  assert.deepEqual([s.beta.dispatched.length, s.alpha.dispatched.length], [0, dispatched]);
  assert.deepEqual(s.wakes.arise(offer("o2"), "beta:b2", run.id), { arisen: false, why: "run-ended" });
  assert.deepEqual(s.wakes.arise(offer("o1"), "beta:b2", run.id, { attempt: "att-1" }), { arisen: false, why: "run-ended" });
  // The one already out still settles: answered by its recipient's read, or unanswered in time.
  s.time.now += UNANSWERED_MS;
  await s.tick();
  assert.deepEqual(s.of("alpha:a2"), [["unanswered", null, "review-ready:p1"]]);
  const quiet = s.written();
  await s.tick();
  assert.equal(s.written(), quiet);
});

// ---- review round 1 ----

/** The session's client says now that it is in its open turn, as it is asked every 20 seconds while the engine runs. */
function saysBusy(s: ReturnType<typeof setup>, session: string) {
  const { started_at } = s.db.prepare("SELECT started_at FROM turn_records WHERE session = ? AND ended IS NULL").get(session) as { started_at: number };
  s.wakes.heard(session, started_at, "busy");
}

/** Runs `change` in the handoff, where the billing check waits: after the send was allowed, before the last look. */
const duringHandoff = (agent: ReturnType<typeof fakeAgent>, change: () => void) => {
  agent.state.during = () => {
    agent.state.during = null;
    change();
  };
};

test("a wake-up isn't handed over once what allowed it is withdrawn during the delivery's wait: the run stopped, Team switched off, the leader removed, access revoked, messaging switched off", async () => {
  const cases: Array<{
    name: string;
    change: (s: ReturnType<typeof setup>, run: string, leader: string) => void;
    /** What goes on saying so, for as long as it stands. */
    still?: (s: ReturnType<typeof setup>) => void;
    after: "run-ended" | "waits";
  }> = [
    { name: "the run is stopped", change: (s, run) => s.runs.stop(run), after: "run-ended" },
    { name: "Team is switched off", change: (s) => s.claims.setSettings(s.ids.P1, { team: "off" }), after: "run-ended" },
    { name: "agents are switched Off", change: (s) => s.claims.setSettings(s.ids.P1, { mode: "off" }), after: "run-ended" },
    { name: "the leader's designation is removed", change: (s, _run, leader) => s.claims.removeDesignation(leader), after: "waits" },
    { name: "the recipient's access is revoked", change: (s) => s.access.revoke({ kind: "session", agent: "alpha", sessionId: "a1" }), after: "waits" },
    { name: "agent messaging is switched off", change: (s) => (s.policy.enabled = false), after: "waits" },
    { name: "the folder is no longer a registered project", change: (s) => s.projects.unregister(P1), after: "waits" },
    {
      name: "the session's own turn began",
      change: (s) => s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES ('alpha:a1', ?)").run(s.time.now),
      still: (s) => saysBusy(s, "alpha:a1"),
      after: "waits",
    },
  ];
  for (const [each, gate] of cases.flatMap((c) => [[c, "a scripted wait"] as const, [c, "the engine's own billing gate"] as const])) {
    const name = `${each.name}, during ${gate}`;
    let during: (() => void) | null = null;
    const change = () => {
      const now = during;
      during = null;
      now?.();
    };
    const s = setup(
      gate === "a scripted wait"
        ? {}
        : {
            alphaProof: async () => {
              await new Promise((done) => setImmediate(done));
              change();
              await new Promise((done) => setImmediate(done));
              return { source: "subscription", paidFallback: false };
            },
          },
    );
    if (gate === "a scripted wait") s.alpha.state.during = change;
    else s.alpha.state.looks = false;
    const { run, leader } = await s.started();
    during = () => {
      // The send was allowed: the turn is reserved and the journal has the message.
      assert.deepEqual([s.wakes.list()[0]!.state, s.count("SELECT COUNT(*) AS n FROM team_turns WHERE state = 'reserved'")], ["sending", 1], name);
      each.change(s, run.id, leader);
    };
    await s.tick();
    const [first] = s.wakes.list().slice(-1);
    // Nothing reached the session, the wake-up is refused and never uncertain, and its turn came back.
    assert.deepEqual([s.alpha.dispatched.length, first!.state, s.messenger.journal.get(first!.messageId!)!.state], [0, "refused", "failed"], name);
    assert.deepEqual(
      s.db
        .prepare("SELECT state, COUNT(*) AS n FROM team_turns GROUP BY state")
        .all()
        .map((r) => ({ ...r })),
      [{ state: "returned", n: 1 }],
      name,
    );
    assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wakes WHERE state IN ('uncertain', 'sent', 'sending')"), 0, name);
    // And nothing goes afterwards, however often the pass runs, while that stands.
    s.time.now += REFUSED_RETRY_MS * 40;
    each.still?.(s);
    for (let i = 0; i < 3; i++) await s.tick();
    assert.equal(s.alpha.dispatched.length, 0, name);
    if (each.after === "run-ended") {
      assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wake_causes WHERE state = 'waiting'"), 0, name);
      assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wakes WHERE state = 'waiting'"), 0, name);
    } else {
      // The request isn't lost: it waits for whoever may be asked.
      assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wake_causes WHERE state = 'waiting' AND reason = 'plan-requested'"), 1, name);
    }
  }
});

test("a wake-up waits for the look at its recipient's folder, then the last look, then goes with nothing between; what is withdrawn during that look stops it, and the turn comes back only if it surely never left", async () => {
  type S = ReturnType<typeof setup>;
  const cases: Array<{ name: string; change?: (s: S, run: string) => void; client?: "uncertain"; after: string[]; turn: string; messages: number }> = [
    { name: "nothing changes", after: ["sent"], turn: "used", messages: 1 },
    { name: "the run is paused", change: (s, run) => s.runs.pause(run), after: ["refused", "waiting"], turn: "returned", messages: 0 },
    { name: "everything is paused", change: (s) => s.runs.pauseAll(), after: ["refused", "waiting"], turn: "returned", messages: 0 },
    { name: "the run is stopped", change: (s, run) => s.runs.stop(run), after: ["refused"], turn: "returned", messages: 0 },
    {
      name: "the recipient's access is revoked",
      change: (s) => s.access.revoke({ kind: "session", agent: "alpha", sessionId: "a1" }),
      // It leads no more, so what it was asked waits for whoever leads next.
      after: ["refused"],
      turn: "returned",
      messages: 0,
    },
    // It may have left, so nothing is given back.
    { name: "the client can't tell", client: "uncertain", after: ["uncertain"], turn: "uncertain", messages: 1 },
  ];
  for (const route of ["a proved delivery", "a delivery its provider bills"] as const)
    for (const each of cases) {
      const name = `${each.name}, ${route}`;
      const s = setup(route === "a proved delivery" ? { alphaProof: async () => ({ source: "subscription", paidFallback: false }) } : { alphaManaged: true });
      s.alpha.state.looks = false;
      if (each.client) s.alpha.state.next = each.client;
      const { run } = await s.started();
      const said: string[] = [];
      s.integrations.beforeHandoff = async (agent, session) => {
        said.push(`look at ${agent}:${session}`);
        // It takes a while, and meanwhile the turn is reserved, the journal has the message and nothing has left.
        await new Promise((done) => setTimeout(done, 20));
        assert.deepEqual(
          [s.wakes.list()[0]!.state, s.count("SELECT COUNT(*) AS n FROM team_turns WHERE state = 'reserved'"), s.alpha.dispatched.length],
          ["sending", 1, 0],
          name,
        );
        each.change?.(s, run.id);
        await new Promise((done) => setTimeout(done, 20));
        // From here to the handover nothing else runs: a task queued now is still waiting when the message leaves.
        setImmediate(() => said.push(`later, with ${s.alpha.dispatched.length} handed over`));
      };
      await s.tick();
      await new Promise((done) => setImmediate(done));
      assert.deepEqual(said, ["look at alpha:a1", `later, with ${each.messages} handed over`], name);
      const states = s.wakes.list().reverse();
      assert.deepEqual([states.map((w) => w.state), s.alpha.dispatched.length], [each.after, each.messages], name);
      assert.deepEqual(
        s.db
          .prepare("SELECT state FROM team_turns")
          .all()
          .map((r) => r.state),
        [each.turn],
        name,
      );
      s.integrations.beforeHandoff = undefined;
      s.time.now += REFUSED_RETRY_MS * 40;
      for (let i = 0; i < 3; i++) await s.tick();
      assert.equal(s.alpha.dispatched.length, each.messages, name);
    }
});

test("a wake-up whose look at the folder took too long isn't handed over, costs no turn, and is tried again until one was made", async () => {
  for (const route of ["a proved delivery", "a delivery its provider bills"] as const) {
    let slow = 2;
    let fresh = false;
    const s = setup({
      ...(route === "a proved delivery" ? { alphaProof: async () => ({ source: "subscription", paidFallback: false }) as const } : { alphaManaged: true }),
      unseen: () => fresh && !(fresh = false),
    });
    s.alpha.state.looks = false;
    await s.started();
    s.integrations.beforeHandoff = async () => void (fresh = slow-- > 0);
    const states = () => s.wakes.list().reverse();
    const turns = () =>
      s.db
        .prepare("SELECT state FROM team_turns ORDER BY reserved_at")
        .all()
        .map((r) => r.state);
    await s.tick();
    assert.deepEqual([states().map((w) => w.state), s.alpha.dispatched.length, turns()], [["refused", "waiting"], 0, ["returned"]], route);
    const { reason } = s.db.prepare("SELECT reason FROM agent_messages").get() as { reason: string };
    assert.match(reason, /couldn't be looked at in time.*It is tried again/);
    s.time.now += REFUSED_RETRY_MS;
    await s.tick();
    assert.equal(s.alpha.dispatched.length, 0, route);
    s.time.now += REFUSED_RETRY_MS * 2;
    await s.tick();
    assert.deepEqual([states().at(-1)!.state, s.alpha.dispatched.length, turns().at(-1)], ["sent", 1, "used"], route);
  }
});

test("what an earlier message's look said of a session doesn't keep back the wake-up after it, which has a look of its own", async () => {
  let fresh = true;
  const s = setup({ unseen: () => fresh && !(fresh = false), looksAnew: () => void (fresh = false) });
  s.alpha.state.looks = false;
  await s.started();
  await s.tick();
  assert.deepEqual([s.wakes.list().map((w) => w.state), s.alpha.dispatched.length], [["sent"], 1]);
});

/** Where a wake-up waits between the reservation of its turn and the handoff: the billing proof, the look at the folder on a route its provider bills, the client's own start-up. */
const WAITS = ["the billing proof", "the look at the folder", "the delivery's own wait"] as const;

/**
 * A wake-up for alpha:a2 that nothing holds, and `during`: what happens in that wait, once. Its cause has a time from
 * which it may go, which has come.
 */
async function ready(wait: (typeof WAITS)[number]) {
  let during: (() => void) | null = null;
  const change = () => {
    const now = during;
    during = null;
    now?.();
  };
  const known: { listed: boolean } = { listed: true };
  const s = setup({
    readiness: async (sessions) =>
      new Map(
        sessions.map((of) => [
          `${of.agent}:${of.sessionId}`,
          { connected: { state: true }, advertised: { state: true, tools: known.listed ? ["list_tasks"] : ["whoami"] } } as never,
        ]),
      ),
    ...(wait === "the billing proof" && {
      alphaProof: async () => {
        await new Promise((done) => setImmediate(done));
        change();
        return { source: "subscription", paidFallback: false } as const;
      },
    }),
    ...(wait === "the look at the folder" && { alphaManaged: true }),
  });
  const { run, leader } = await s.settled();
  if (wait === "the delivery's own wait") s.alpha.state.during = change;
  else s.alpha.state.looks = false;
  if (wait === "the look at the folder")
    s.integrations.beforeHandoff = async () => {
      await new Promise((done) => setImmediate(done));
      change();
    };
  works(s, { "alpha:a2": P1, "beta:b2": P1 });
  s.wakes.arise(offer("o1"), "alpha:a2", run.id, { notBefore: s.time.now + 60_000 });
  s.time.now += 61_000;
  const mine = () => s.wakes.list().filter((w) => w.recipient === "alpha:a2");
  return { s, run: run.id, leader, known, mine, during: (act: () => void) => (during = act) };
}
type Ready = Awaited<ReturnType<typeof ready>>;

/**
 * What makes each hold true: every hold there is, so one that is added has no entry until somebody says how it comes
 * about, and then it is held to the same rule as the rest.
 */
const HOLDS: Record<WakeHold, Record<string, (r: Ready) => void>> = {
  grouping: { "the clock is set back": ({ s }) => (s.time.now -= 600_000) },
  outstanding: {
    "an earlier one went": ({ s, run }) => {
      s.db.prepare("INSERT INTO team_wakes(id, run, recipient, state, created_at) VALUES ('w-early', ?, 'alpha:a2', 'waiting', 1)").run(run);
      s.db.prepare("UPDATE team_wakes SET state = 'sending', message = 'm-early', causes = '[]', sending_at = 1, handed_at = 1 WHERE id = 'w-early'").run();
      s.db.prepare("UPDATE team_wakes SET state = 'uncertain' WHERE id = 'w-early'").run();
    },
  },
  paused: { "the run is": ({ s, run }) => s.runs.pause(run), "every run is": ({ s }) => s.runs.pauseAll() },
  "turn-limit": {
    // A turn that is reserved for it is its own. So it is taken back first.
    "the run's turns are used": ({ s, run }) => {
      s.db.prepare("UPDATE team_turns SET state = 'returned', settled_at = 1 WHERE state = 'reserved'").run();
      s.runs.setLimit(run, s.used(run));
    },
  },
  busy: {
    "its client says so": ({ s }) => (s.alpha.state.turn.a2 = true),
    "its turn is recorded": ({ s }) => turnOf(s, "alpha:a2"),
  },
  closed: {
    "it would have to be opened": ({ s }) => s.alpha.state.shut.add("a2"),
    "its client doesn't list it": ({ s }) => delete s.alpha.sessions.a2,
  },
  "not-ready": { "its client listed the tools without this one": ({ known }) => (known.listed = false) },
  "sessions-working": { "as many as may": ({ s }) => (s.readings.workingSessions = TEAM_DEFAULTS.workingSessions) },
  "usage-limit": { "its last turn ended at one": ({ s }) => stoppedTurn(s, "alpha:a2", "usage-limit") },
  "provider-error": { "its last turn ended at one": ({ s }) => stoppedTurn(s, "alpha:a2", "error") },
  "low-memory": { "little is free": ({ s }) => (s.readings.freeMemoryMb = 100) },
  "low-disk": { "little is free": ({ s }) => (s.readings.freeDiskMb = 100) },
  billing: { "nothing is left to use": ({ s }) => (s.alpha.state.blocked = "Nothing left to use.") },
  "not-permitted": {
    "its access is revoked": ({ s }) => s.access.revoke({ kind: "session", agent: "alpha", sessionId: "a2" }),
    "it is in another project": ({ s }) => (s.alpha.sessions.a2 = P2),
    ...Object.fromEntries(
      Object.entries(UNTOLD).map(([why, at]) => [`which project it is in can't be told: ${why}`, ({ s }: Ready) => (s.alpha.sessions.a2 = at)]),
    ),
    "agent messaging is off": ({ s }) => (s.policy.enabled = false),
    "nothing can be done about its cause now": ({ s }) => s.later.add("o1"),
    "its cause can't be read": ({ s }) => s.broken.add("o1"),
  },
  "folder-busy": {
    "another session has its turn there": ({ s }) => turnOf(s, "beta:b2"),
    // Neither move is in a log yet.
    "its client has it where another session works": ({ s }) => {
      works(s, { "alpha:a2": own("a2") });
      turnOf(s, "beta:b2");
      s.alpha.sessions.a2 = P1;
    },
    "another session's client has that one come there in its turn": ({ s }) => {
      works(s, { "beta:b2": own("b2") });
      turnOf(s, "beta:b2");
      s.beta.sessions.b2 = P1;
    },
  },
};

test("whatever holds a wake-up holds it at the last look as well: true before the pass or only during any wait, nothing is sent and no turn is spent", async () => {
  assert.deepEqual(Object.keys(HOLDS).sort(), [...WAKE_HOLDS].sort(), "every hold there is says how it comes about");
  for (const wait of WAITS) {
    const free = await ready(wait);
    await free.s.tick();
    assert.deepEqual([free.mine().map((w) => w.state), free.s.used(free.run)], [["sent"], 2], `with nothing in its way it goes, ${wait}`);
    for (const hold of WAKE_HOLDS)
      for (const [how, make] of Object.entries(HOLDS[hold])) {
        const name = `${hold}, ${how}, ${wait}`;
        const before = await ready(wait);
        before.mine();
        if (hold !== "outstanding") make(before);
        else {
          make(before);
          assert.equal(before.mine().length, 1);
        }
        await before.s.tick();
        const waiting = before.mine().find((w) => w.state === "waiting");
        assert.deepEqual([waiting?.hold, before.s.alpha.dispatched.length, before.s.used(before.run)], [hold, 1, 1], `${name}: before the pass`);

        const r = await ready(wait);
        let refused: unknown = null;
        r.during(() => {
          assert.deepEqual([r.mine()[0]!.state, r.s.used(r.run)], ["sending", 2], name);
          try {
            make(r);
          } catch (error) {
            refused = error;
          }
        });
        await r.s.tick();
        if (hold === "outstanding") {
          // Storage keeps it from ever coming true: a session has one that is out, and this is it.
          assert.match(String(refused), /UNIQUE/, name);
          continue;
        }
        assert.equal(refused, null, name);
        const went = r.mine().find((w) => w.messageId !== null);
        assert.deepEqual([r.s.alpha.dispatched.length, went!.state, r.s.messenger.journal.get(went!.messageId!)!.state], [1, "refused", "failed"], name);
        assert.deepEqual([r.s.used(r.run), r.s.count("SELECT COUNT(*) AS n FROM team_turns WHERE state <> 'returned'")], [1, 1], `${name}: its turn came back`);
        assert.equal(r.s.count("SELECT COUNT(*) AS n FROM team_wake_causes WHERE subject = 'o1' AND state = 'waiting'"), 1, `${name}: it isn't lost`);
      }
  }
});

test("a session whose project can't be told isn't given up on: its wake-up waits, and goes once it can be", async () => {
  for (const [why, at] of Object.entries(UNTOLD)) {
    const { s, run, mine } = await ready("the delivery's own wait");
    assert.equal(s.projects.placeUncached(at)?.project?.id, s.ids.P1, "ordinary placement takes it for the project around it");
    s.alpha.sessions.a2 = at;
    for (let i = 0; i < 3; i++) await s.tick();
    assert.deepEqual([mine().map((w) => [w.state, w.hold]), s.alpha.dispatched.length, s.used(run)], [[["waiting", "not-permitted"]], 1, 1], why);
    s.alpha.sessions.a2 = P1;
    await s.tick();
    assert.deepEqual([mine().map((w) => w.state), s.used(run)], [["sent"], 2], why);
  }
});

test("nothing is raised for a task that was moved out of its run's project, and storage refuses it as well", async () => {
  const s = setup();
  const { run } = await s.settled();
  const move = (project: string) => {
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.ws.task("t1")!;
    s.ws.update({ ...body, project }, revision);
  };
  const insert = (subject: string, task: string | null) =>
    s.db
      .prepare(
        "INSERT INTO team_wake_causes(run, recipient, reason, subject, task, state, armed, first_at, at) VALUES (?, 'beta:b2', 'task-offered', ?, ?, 'waiting', (SELECT max(armed) + 1 FROM team_wake_causes), 1, 1)",
      )
      .run(run.id, subject, task);
  // It was raised and dropped before the move: it isn't raised again either.
  s.beta.state.turn.b2 = true;
  s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id);
  s.gone.add("o1");
  await s.tick();
  s.gone.clear();
  move(s.ids.P2);
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), { arisen: false, why: "not-ruled" });
  assert.deepEqual(s.wakes.arise(offer("o2", "t1"), "beta:b2", run.id), { arisen: false, why: "not-ruled" });
  assert.throws(() => insert("o3", "t1"), /a task its rules hold for/);
  insert("o4", "t2");
  move(s.ids.P1);
  assert.deepEqual(s.wakes.arise(offer("o1", "t1"), "beta:b2", run.id), { arisen: true, renewed: true });
  // Nor for one that is no task of the run.
  assert.throws(() => insert("o5", "no-such-task"), /a task its rules hold for/);
});

test("a cause that stops standing during any wait stops the wake-up it is in: what is left goes in a later one, at its own time", async () => {
  const ways: Record<string, (r: Ready) => void> = {
    "it is over": ({ s }) => s.gone.add("o1"),
    "nothing can be done about it now": ({ s }) => s.later.add("o1"),
    "it can't be read": ({ s }) => s.broken.add("o1"),
    "its session read it": ({ s }) => {
      s.wakes.seen("alpha:a2", { project: s.ids.P1 }, s.wakes.mark());
    },
  };
  for (const wait of WAITS)
    for (const [how, make] of Object.entries(ways)) {
      const name = `${how}, ${wait}`;
      const alone = await ready(wait);
      alone.during(() => make(alone));
      await alone.s.tick();
      assert.deepEqual([alone.s.alpha.dispatched.length, alone.mine().at(-1)!.state, alone.s.used(alone.run)], [1, "refused", 1], name);

      // With another in it, which nothing happened to.
      const both = await ready(wait);
      both.s.wakes.arise(offer("o2"), "alpha:a2", both.run);
      both.s.hidden.add("o2");
      both.during(() => make(both));
      await both.s.tick();
      assert.deepEqual([both.s.alpha.dispatched.length, both.mine().at(-1)!.state, both.s.used(both.run)], [1, "refused", 1], name);
      both.s.time.now += REFUSED_RETRY_MS;
      await both.s.tick();
      const [sent] = both.mine();
      assert.deepEqual([sent!.state, sent!.causes.map((c) => c.subject), both.s.used(both.run)], ["sent", ["o2"], 2], name);
    }
  // A leader's cause goes only to the designation that leads the run.
  const s = setup();
  const { run, leader } = await s.settled();
  s.wakes.arise({ reason: "task-blocked", subject: "c1:1" }, null, run.id);
  s.time.now += TEAM_DEFAULTS.leaderDigestMs;
  s.alpha.state.during = () => s.claims.removeDesignation(leader);
  await s.tick();
  assert.deepEqual([s.of("alpha:a1").at(-1)![0], s.used(run.id), s.alpha.dispatched.length], ["refused", 1, 1]);
});

test("a wake-up that lost its urgent cause during the wait doesn't take a gathered one along early", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise({ reason: "review-ready", subject: "p1", task: "t1" }, "alpha:a1", run.id);
  s.wakes.arise({ reason: "task-blocked", subject: "c1:1", task: "t2" }, null, run.id);
  const at = s.time.now;
  s.alpha.state.during = () => s.gone.add("p1");
  await s.tick();
  s.alpha.state.during = null;
  assert.deepEqual(
    s
      .of("alpha:a1")
      .slice(1)
      .map((w) => w[0]),
    ["refused", "waiting"],
  );
  assert.deepEqual([s.alpha.dispatched.length, s.used(run.id)], [1, 1]);
  while (s.alpha.dispatched.length < 2) {
    s.time.now += 5000;
    await s.tick();
  }
  assert.ok(s.time.now - at >= TEAM_DEFAULTS.leaderDigestMs, "it waited out its gathering");
  assert.deepEqual(s.of("alpha:a1").at(-1), ["sent", null, "task-blocked:c1:1"]);
});

test("an uncertain wake-up follows the journal also once no run is left: it arrived after all, or it never did", async () => {
  for (const word of ["observed", "failed"] as const) {
    const s = setup();
    const { run } = await s.started();
    s.alpha.state.next = "uncertain";
    await s.tick();
    const [wake] = s.wakes.list();
    assert.equal(wake!.state, "uncertain");
    s.runs.stop(run.id);
    await s.tick();
    assert.equal(s.wakes.list()[0]!.state, "uncertain");
    const failed = word === "failed";
    if (failed) s.db.prepare("UPDATE agent_messages SET state = 'failed' WHERE id = ?").run(wake!.messageId);
    else {
      s.alpha.evidence.set(wake!.messageId!, word);
      s.messenger.follow(s.time.now);
    }
    await s.tick();
    assert.equal(s.wakes.list()[0]!.state, failed ? "refused" : "sent");
    s.time.now += UNANSWERED_MS + 60_000;
    await s.tick();
    assert.equal(s.wakes.list()[0]!.state, failed ? "refused" : "unanswered");
    // With nothing out and no run, a pass is one read again.
    const written = s.written();
    await s.tick();
    assert.equal(s.written(), written);
  }
});

test("a session that moves while its wake-up waits for billing isn't handed it: the wake-up's own run gets its turn back, and no other project's run pays", async () => {
  for (const other of ["paused", "running", "none", "no folder", "unreadable"] as const) {
    for (const gate of ["a scripted wait", "the engine's own billing gate"] as const) {
      const label = `${other}, ${gate}`;
      let during: (() => void) | null = null;
      const change = () => {
        const now = during;
        during = null;
        now?.();
      };
      const s = setup(
        gate === "a scripted wait"
          ? {}
          : {
              alphaProof: async () => {
                await new Promise((done) => setImmediate(done));
                change();
                return { source: "subscription", paidFallback: false };
              },
            },
      );
      if (gate === "a scripted wait") s.alpha.state.during = change;
      else s.alpha.state.looks = false;
      const { run } = await s.started();
      let runB: string | null = null;
      if (other === "paused" || other === "running") {
        s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
        runB = s.runs.start(s.ids.P2, { goal: GOAL, leader: (await s.claims.designate(s.ids.P2, "beta:b1", "leader-2")).designation }).id;
        s.beta.state.turn.b1 = true; // project two's own leader is busy, so nothing else is sent there
        if (other === "paused") s.runs.pause(runB);
      }
      during = () => {
        assert.equal(s.wakes.list().find((w) => w.recipient === "alpha:a1")!.state, "sending", label);
        if (other === "no folder") (s.alpha.sessions as Record<string, string | null>).a1 = null;
        else if (other === "unreadable") delete s.alpha.sessions.a1;
        else s.alpha.sessions.a1 = P2;
      };
      await s.tick();
      const [first] = s.wakes.list({ run: run.id }).slice(-1);
      assert.deepEqual([s.alpha.dispatched.length, first!.state, s.messenger.journal.get(first!.messageId!)!.state], [0, "refused", "failed"], label);
      assert.deepEqual([s.used(run.id), runB && s.used(runB)], [0, runB && 0], label);
      // It isn't over: the session may come back, and a folder that couldn't be read is no word on whether it left.
      assert.match(s.messenger.journal.get(first!.messageId!)!.reason!, /^The team wake-up wasn't handed over: .+ It is tried again\.$/, label);
      assert.equal(s.count(`SELECT COUNT(*) AS n FROM team_turns WHERE run IS NOT '${run.id}'`), 0, label);
      // Away, it isn't asked again. Back, it is.
      s.time.now += REFUSED_RETRY_MS;
      await s.tick();
      assert.equal(s.alpha.dispatched.length, 0, label);
      s.alpha.sessions.a1 = P1;
      await s.tick();
      assert.deepEqual([s.alpha.dispatched.length, s.used(run.id), runB && s.used(runB)], [1, 1, runB && 0], label);
    }
  }
});

test("at the last look each cause is asked again: with one withdrawn during the wait it isn't handed over, and the rest go in the next; with none left there is no next", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  duringHandoff(s.beta, () => s.gone.add("o1"));
  await s.tick();
  // What it was allowed for isn't what it would go for now. It says what it was for, and its turn comes back.
  const stopped = ["refused", null, "task-offered:o1 task-offered:o2"];
  assert.deepEqual([s.of("beta:b2")[0], s.of("beta:b2")[1]![0], s.beta.dispatched.length, s.used(run.id)], [stopped, "waiting", 0, 1]);
  s.time.now += REFUSED_RETRY_MS;
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length, s.used(run.id)], [[stopped, ["sent", null, "task-offered:o2"]], 1, 2]);
  assert.deepEqual(
    s.db
      .prepare("SELECT subject, state, why FROM team_wake_causes WHERE recipient = 'beta:b2' ORDER BY seq")
      .all()
      .map((r) => ({ ...r })),
    [
      { subject: "o1", state: "dropped", why: "gone" },
      { subject: "o2", state: "sent", why: null },
    ],
  );
  await s.read(B2);
  s.wakes.arise(offer("o3"), "beta:b2", run.id);
  duringHandoff(s.beta, () => s.gone.add("o3"));
  await s.tick();
  // Nothing it was for still stood: not handed over, the turn back, and no cause left to try again.
  assert.deepEqual([s.of("beta:b2").at(-1), s.beta.dispatched.length, s.used(run.id)], [["refused", null, "task-offered:o3"], 1, 2]);
  s.time.now += REFUSED_RETRY_MS * 40;
  await s.tick();
  assert.deepEqual([s.beta.dispatched.length, s.count("SELECT COUNT(*) AS n FROM team_wakes WHERE state = 'waiting'")], [1, 0]);
});

test("a cause nothing can be done about at this moment isn't over: it waits, the others go without it, and it goes once it can", async () => {
  const s = setup();
  const { run } = await s.settled();
  const state = (subject: string) => (s.db.prepare("SELECT state FROM team_wake_causes WHERE subject = ?").get(subject) as { state: string }).state;
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  s.later.add("o2");
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), state("o2")], [[["sent", null, "task-offered:o1"]], "waiting"]);
  await s.read(B2);
  assert.equal(state("o2"), "seen", "its own read shows it whatever it can do about it");

  // It becomes so during the wait: the wake-up isn't handed over, and the next goes for the other.
  s.wakes.arise(offer("o3"), "beta:b2", run.id);
  s.wakes.arise(offer("o4"), "beta:b2", run.id);
  duringHandoff(s.beta, () => s.later.add("o4"));
  await s.tick();
  assert.deepEqual([state("o3"), state("o4"), s.beta.dispatched.length, s.used(run.id)], ["waiting", "waiting", 1, 2]);
  s.time.now += REFUSED_RETRY_MS;
  await s.tick();
  assert.deepEqual([s.of("beta:b2").at(-1), state("o4"), s.beta.dispatched.length], [["sent", null, "task-offered:o3"], "waiting", 2]);
  s.hidden.add("o4");
  await s.read(B2);
  await s.tick();
  assert.deepEqual([s.of("beta:b2").at(-1), s.beta.dispatched.length], [["waiting", "not-permitted", "task-offered:o4"], 2]);
  s.later.clear();

  // And with nothing else in it, the wake-up isn't handed over, its turn comes back and it is tried again.
  const used = s.used(run.id);
  duringHandoff(s.beta, () => s.later.add("o4"));
  await s.tick();
  const refused = s.wakes.list().find((w) => w.causes.length === 1 && w.causes[0]!.subject === "o4" && w.state === "refused")!;
  assert.match(s.messenger.journal.get(refused.messageId!)!.reason!, /It is tried again/);
  assert.deepEqual([state("o4"), s.beta.dispatched.length, s.used(run.id)], ["waiting", 2, used]);
  s.later.clear();
  s.time.now += REFUSED_RETRY_MS;
  s.beta.state.next = "uncertain";
  await s.tick();
  assert.deepEqual([s.of("beta:b2").at(-1), s.beta.dispatched.length], [["uncertain", null, "task-offered:o4"], 3]);

  // Dismissed while nothing can be done about it: it isn't over, so it waits again.
  s.later.add("o4");
  s.wakes.dismiss(s.wakes.list().find((w) => w.state === "uncertain")!.id);
  assert.equal(state("o4"), "waiting");
  // Storage lets no cause out of a wake-up that is on its way.
  s.later.clear();
  s.beta.state.next = "hang";
  void s.tick();
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(state("o4"), "sent");
  assert.throws(
    () => s.db.prepare("UPDATE team_wake_causes SET state = 'waiting', wake = NULL, leader = NULL, settled_at = NULL WHERE subject = 'o4'").run(),
    /renewed only by/,
  );
});

test("a late follower pass respects the earlier wake deadline without assuming delivery or resending", async () => {
  for (const mode of ["lost", "live", "early uncertainty"] as const) {
    const s = setup({ time: { now: Date.now() } });
    const { run } = await s.started();
    await s.tick();
    const wake = s.wakes.list()[0]!;
    const id = wake.messageId!;
    const sent = wake.sentAt!;
    assert.equal(wake.state, "sent");
    if (mode === "live") s.alpha.integration.delivery!.pendingActive = (session, message) => session === "a1" && message === id;
    if (mode === "early uncertainty") {
      s.alpha.evidence.set(id, "unknown");
      s.messenger.follow(sent + UNANSWERED_MS - 1);
    }
    // The engine slept through both the 30-minute wake deadline and the longer pending-delivery limit.
    s.time.now = Math.max(sent, s.messenger.journal.get(id)!.updatedAt) + 60 * 60_000;
    s.messenger.follow(s.time.now);
    await s.tick();
    const status = () => [s.wakes.wake(wake.id)!.state, s.messenger.journal.get(id)!.state, s.used(run.id), s.alpha.dispatched.length];
    const state = mode === "early uncertainty" ? "uncertain" : "unanswered";
    assert.deepEqual(status(), [state, mode === "live" ? "queued" : "uncertain", 1, 1], mode);
    s.alpha.evidence.set(id, "observed");
    s.messenger.follow(++s.time.now);
    await s.tick();
    assert.deepEqual(status(), [mode === "early uncertainty" ? "sent" : "unanswered", "observed", 1, 1], mode);
    s.db.close();
  }
});

test("after an hour away a new cause can wake the same session once while the old message awaits evidence", async () => {
  const s = setup({ time: { now: Date.now() } });
  const { run } = await s.started();
  await s.tick();
  const first = s.wakes.list()[0]!;
  const id = first.messageId!;
  s.time.now = Math.max(first.sentAt!, s.messenger.journal.get(id)!.updatedAt) + 61 * 60_000;
  s.messenger.follow(s.time.now);
  s.wakes.arise({ reason: "review-ready", subject: "p1" }, first.recipient, run.id);
  await s.tick();
  await s.tick();
  assert.deepEqual(s.of(first.recipient), [
    ["unanswered", null, `plan-requested:${run.id}`],
    ["sent", null, "review-ready:p1"],
  ]);
  assert.equal(s.messenger.journal.get(id)!.state, "uncertain");
  const next = s.wakes.list()[0]!;
  assert.deepEqual(
    s.alpha.dispatched.map((m) => m.id),
    [id, next.messageId],
  );
  assert.equal(s.used(run.id), 2);
  s.db.close();
});

test("a sent wake-up follows the journal: a delivery that turns uncertain holds later ones, and one that turns out refused is tried again", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  const [first] = s.wakes.list();
  assert.deepEqual([first!.state, s.messenger.journal.get(first!.messageId!)!.state], ["sent", "queued"]);
  // The client took it, and then its evidence of the message is gone: the journal says uncertain.
  s.beta.evidence.set(first!.messageId!, "unknown");
  s.messenger.follow(s.time.now);
  assert.equal(s.messenger.journal.get(first!.messageId!)!.state, "uncertain");
  await s.tick();
  assert.equal(s.wakes.wake(first!.id)!.state, "uncertain");
  // Time doesn't settle an uncertain one, and a later event is held behind it without a turn.
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  s.time.now += UNANSWERED_MS * 2;
  for (let i = 0; i < 3; i++) await s.tick();
  assert.deepEqual(s.of("beta:b2"), [
    ["uncertain", null, "task-offered:o1"],
    ["waiting", "outstanding", "task-offered:o2"],
  ]);
  assert.deepEqual([s.beta.dispatched.length, s.used(run.id)], [1, 2]);
  // Evidence appears after all: it arrived. The wake-up is sent again in the record, never in fact, and from then it
  // has its time to be answered.
  s.beta.evidence.set(first!.messageId!, "observed");
  s.messenger.follow(s.time.now);
  await s.tick();
  assert.deepEqual([s.wakes.wake(first!.id)!.state, s.beta.dispatched.length], ["sent", 1]);
  s.time.now += UNANSWERED_MS;
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [
    ["unanswered", null, "task-offered:o1"],
    ["sent", null, "task-offered:o2"],
  ]);
  // The second is queued, and then its client says it definitely failed. The wake-up is refused and its cause is
  // tried again: it never arrived.
  const second = s.wakes.list()[0]!;
  s.beta.evidence.set(second.messageId!, { failed: "the session closed before it was read" });
  s.messenger.follow(s.time.now);
  assert.equal(s.messenger.journal.get(second.messageId!)!.state, "failed");
  // The leader's and the first offer's turns are used. This one's came back, though its client had taken it.
  assert.equal(s.used(run.id), 2);
  await s.tick();
  assert.deepEqual(s.of("beta:b2").slice(1), [
    ["refused", null, "task-offered:o2"],
    ["waiting", "not-permitted", "task-offered:o2"],
  ]);
  s.time.now += REFUSED_RETRY_MS;
  await s.tick();
  // Three handoffs in all: the first offer's, the second's that never arrived, and the second's again.
  assert.deepEqual([s.of("beta:b2").at(-1), s.beta.dispatched.length], [["sent", null, "task-offered:o2"], 3]);
});

test("a refusal learned after a wake-up was settled doesn't strand its cause", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  const [first] = s.wakes.list();
  s.time.now += UNANSWERED_MS;
  await s.tick();
  assert.equal(s.wakes.wake(first!.id)!.state, "unanswered");
  await s.tick();
  assert.equal(s.beta.dispatched.length, 1);
  // Much later the client says the queued message never reached the session.
  s.beta.evidence.set(first!.messageId!, { failed: "never read" });
  s.messenger.follow(s.time.now);
  await s.tick();
  // The settled wake-up stays as it is. Its cause waits again and goes in a new one.
  assert.equal(s.wakes.wake(first!.id)!.state, "unanswered");
  await s.tick();
  assert.deepEqual(
    [s.of("beta:b2"), s.beta.dispatched.length],
    [
      [
        ["unanswered", null, "task-offered:o1"],
        ["sent", null, "task-offered:o1"],
      ],
      2,
    ],
  );
});

test("every state of a wake-up against every later word of the journal", async () => {
  type Made = { s: ReturnType<typeof setup>; id: string; message: string; look: () => void };
  /** A wake-up for an offer to b2, brought to the named state by the real path to it. */
  const make = async (state: string): Promise<Made> => {
    const s = setup();
    const { run } = await s.settled();
    s.wakes.arise(offer("o1"), "beta:b2", run.id);
    let look = () => void s.wakes.reconcile();
    if (state === "sending") {
      // Left by an engine that stopped: another engine's wake-ups, over the same ledger, find it.
      s.beta.state.next = "hang";
      void s.wakes.tick();
      for (let i = 0; i < 200 && !s.beta.state.hung; i++) await new Promise((done) => setImmediate(done));
      const later = new TeamWakes(s.db, {
        runs: s.runs,
        integrations: s.integrations,
        access: s.access,
        projectNow: () => s.ids.P1,
        leadsTo: (folder) => folder,
        settings: (project) => s.claims.settings(project),
        send: async () => ({ heldBack: "test", reason: "off" }),
      });
      later.stands.register("task-offered", () => true);
      look = () => void later.reconcile();
    } else {
      if (state === "uncertain" || state === "dismissed") s.beta.state.next = "uncertain";
      if (state === "refused") s.beta.state.next = "refused";
      await s.tick();
      s.beta.state.next = "queued";
      if (state === "answered") {
        // Answered by a read that didn't show the offer: the cause is still out.
        s.hidden.add("o1");
        await s.read(B2);
      }
      if (state === "unanswered") {
        s.time.now += UNANSWERED_MS;
        await s.tick();
      }
      if (state === "dismissed") s.wakes.dismiss(s.wakes.list()[0]!.id);
    }
    const wake = s.wakes.list().find((w) => w.messageId !== null)!;
    assert.equal(wake.state, state === "dismissed" ? "uncertain" : state, state);
    return { s, id: wake.id, message: wake.messageId!, look };
  };
  const words: Array<MessageState | null> = ["accepted", "queued", "observed", "uncertain", "failed", null];
  /** What the wake-up is afterwards, for each word in that order. */
  const expected: Record<string, string[]> = {
    sending: ["uncertain", "sent", "sent", "uncertain", "refused", "uncertain"],
    sent: ["sent", "sent", "sent", "uncertain", "refused", "sent"],
    uncertain: ["uncertain", "sent", "sent", "uncertain", "refused", "uncertain"],
    answered: ["answered", "answered", "answered", "answered", "answered", "answered"],
    unanswered: ["unanswered", "unanswered", "unanswered", "unanswered", "unanswered", "unanswered"],
    dismissed: ["uncertain", "uncertain", "uncertain", "uncertain", "uncertain", "uncertain"],
    refused: ["refused", "refused", "refused", "refused", "refused", "refused"],
  };
  for (const [state, after] of Object.entries(expected)) {
    for (const [i, word] of words.entries()) {
      const made = await make(state);
      const label = `${state} then ${word}`;
      // The journal's own row, as the follower or retention would leave it. Null: the row is gone.
      if (word === null) made.s.db.prepare("DELETE FROM agent_messages WHERE id = ?").run(made.message);
      else made.s.db.prepare("UPDATE agent_messages SET state = ? WHERE id = ?").run(word, made.message);
      made.look();
      made.look();
      assert.equal(made.s.wakes.wake(made.id)!.state, after[i], label);
      // The cause is never stranded and never doubled. A definite refusal means it didn't arrive, so it waits again
      // (a refused wake-up's cause already does, and so does one the owner dismissed). Otherwise it stays with the
      // wake-up it went with.
      const cause = made.s.db.prepare("SELECT state FROM team_wake_causes WHERE subject = 'o1'").get() as { state: string };
      const waitsAgain = word === "failed" || state === "refused" || state === "dismissed";
      assert.equal(cause.state, waitsAgain ? "waiting" : "sent", label);
      assert.equal(made.s.count("SELECT COUNT(*) AS n FROM team_wake_causes WHERE subject = 'o1'"), 1, label);
      // Whatever the journal says, nothing is handed over a second time by looking.
      assert.ok(made.s.beta.dispatched.length <= 1, label);
    }
  }
});

test("a read during the handoff is kept whatever the handoff then says: queued or uncertain is answered, refused stays refused, and nothing is left holding later work", async () => {
  for (const outcome of ["queued", "uncertain", "refused"] as const) {
    for (const shown of [true, false]) {
      const s = setup();
      const { run } = await s.settled();
      const label = `${outcome}, ${shown ? "shown" : "not shown"}`;
      if (!shown) s.hidden.add("o1");
      s.wakes.arise(offer("o1"), "beta:b2", run.id);
      s.beta.state.next = "ask";
      const pass = s.wakes.tick();
      for (let i = 0; i < 200 && !s.beta.state.answer; i++) await new Promise((done) => setImmediate(done));
      assert.equal(s.of("beta:b2")[0]![0], "sending", label);
      // The recipient calls list_tasks while its client is still taking the message.
      await s.read(B2);
      s.beta.state.answer!(
        outcome === "queued"
          ? { state: "queued", receipt: "r" }
          : outcome === "uncertain"
            ? { state: "uncertain", reason: "maybe" }
            : { state: "refused", reason: "no" },
      );
      await pass;
      s.beta.state.next = "queued";
      const cause = () => (s.db.prepare("SELECT state FROM team_wake_causes WHERE subject = 'o1'").get() as { state: string }).state;
      if (outcome === "refused") {
        // It didn't arrive, and the read wasn't an answer to it. What the read showed is seen; what it didn't waits again.
        assert.deepEqual([s.of("beta:b2")[0]![0], cause()], ["refused", shown ? "seen" : "waiting"], label);
      } else {
        assert.deepEqual([s.of("beta:b2")[0]![0], cause()], ["answered", shown ? "seen" : "sent"], label);
      }
      // Later work for that session isn't held by it.
      s.wakes.arise(offer("o2"), "beta:b2", run.id);
      s.time.now += REFUSED_RETRY_MS * 40;
      await s.tick();
      assert.ok(
        s.of("beta:b2").some(([state, , causes]) => state === "sent" && String(causes).includes("task-offered:o2")),
        `${label}: ${JSON.stringify(s.of("beta:b2"))}`,
      );
    }
  }
});

test("an engine that stops during a wake-up's wait or handoff never claims it was answered, whatever the session read meanwhile", async () => {
  for (const when of ["the billing wait", "the handoff"] as const) {
    const dir = mkdtempSync(join(root, "stops-"));
    const file = join(dir, "ledger.db");
    let waiting = false;
    const first = setup({
      db: openDb(file),
      ...(when === "the billing wait" && {
        alphaProof: () => {
          waiting = true;
          return new Promise(() => {});
        },
      }),
    });
    const { run } = await first.started();
    if (when === "the handoff") first.alpha.state.next = "ask";
    void first.wakes.tick();
    for (let i = 0; i < 200 && !waiting && !first.alpha.state.answer; i++) await new Promise((done) => setImmediate(done));
    assert.equal(first.wakes.list()[0]!.state, "sending", when);
    // The session reads its tasks, and then the engine stops: nothing can say whether that read came after the message.
    await first.read(A1);
    assert.equal(first.wakes.list()[0]!.state, "sending", when);
    const second = setup({ db: openDb(file), time: first.time });
    second.wakes.reconcile();
    const [left] = second.wakes.list();
    assert.deepEqual([left!.state, left!.settledAt, second.used(run.id)], ["uncertain", null, 1], when);
    // Later work is held behind it, as behind any uncertain one, until the session's next read.
    second.wakes.arise({ reason: "review-ready", subject: "p1" }, "alpha:a1", run.id);
    await second.tick();
    assert.deepEqual(second.of("alpha:a1").at(-1), ["waiting", "outstanding", "review-ready:p1"], when);
    second.hidden.add("p1");
    await second.read(A1);
    assert.equal(second.wakes.wake(left!.id)!.state, "answered", when);
    await second.tick();
    assert.deepEqual(second.of("alpha:a1").at(-1), ["sent", null, "review-ready:p1"], when);
    second.db.close();
    first.db.close();
  }
});

test("every read against every order of the delivery's outcome", async () => {
  for (const outcome of ["queued", "uncertain", "refused"] as const) {
    // The read comes before anything was sent: what it showed needs no wake-up at all.
    {
      const s = setup();
      const { run } = await s.settled();
      s.wakes.arise(offer("o1"), "beta:b2", run.id);
      await s.read(B2);
      s.beta.state.next = outcome;
      await s.tick();
      assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length, s.used(run.id)], [[], 0, 1], `before, ${outcome}`);
    }
    // The read comes while the send waits for billing, before the message is handed over. What it showed needs no
    // wake-up any more. What it didn't still goes, and that read can't answer a message the session didn't have yet.
    for (const shown of [true, false]) {
      const label = `during the billing wait, ${outcome}, ${shown ? "shown" : "not shown"}`;
      const s = setup();
      const { run } = await s.settled();
      if (!shown) s.hidden.add("o1");
      s.wakes.arise(offer("o1"), "beta:b2", run.id);
      s.beta.state.next = outcome;
      duringHandoff(s.beta, () => s.wakes.seen("beta:b2", { project: s.ids.P1 }, s.wakes.mark()));
      await s.tick();
      s.beta.state.next = "queued";
      if (shown) {
        assert.deepEqual([s.of("beta:b2").map((w) => w[0]), s.beta.dispatched.length, s.used(run.id)], [["refused"], 0, 1], label);
        continue;
      }
      const expected = outcome === "queued" ? ["sent"] : outcome === "uncertain" ? ["uncertain"] : ["refused", "waiting"];
      assert.deepEqual(
        s.of("beta:b2").map((w) => w[0]),
        expected,
        label,
      );
      if (outcome === "refused") continue;
      await s.read(B2);
      assert.equal(s.of("beta:b2")[0]![0], "answered", label);
    }
    // The read comes after the outcome is known.
    {
      const s = setup();
      const { run } = await s.settled();
      s.wakes.arise(offer("o1"), "beta:b2", run.id);
      s.beta.state.next = outcome;
      await s.tick();
      s.beta.state.next = "queued";
      await s.read(B2);
      const states = s.of("beta:b2").map((w) => w[0]);
      // Sent or uncertain: answered. Refused: the cause was waiting to be tried again, and the read settles it.
      assert.deepEqual(states, outcome === "refused" ? ["refused", "cancelled"] : ["answered"], `after, ${outcome}`);
      assert.equal((s.db.prepare("SELECT state FROM team_wake_causes WHERE subject = 'o1'").get() as { state: string }).state, "seen", `after, ${outcome}`);
      s.time.now += REFUSED_RETRY_MS * 40;
      await s.tick();
      assert.equal(s.beta.dispatched.length, outcome === "refused" ? 0 : 1, `after, ${outcome}`);
    }
  }
  // A read after the time limit, and after the owner's dismissal, still settles the cause it shows.
  for (const end of ["unanswered", "dismissed"] as const) {
    const s = setup();
    const { run } = await s.settled();
    s.wakes.arise(offer("o1"), "beta:b2", run.id);
    if (end === "dismissed") s.beta.state.next = "uncertain";
    await s.tick();
    if (end === "unanswered") {
      s.time.now += UNANSWERED_MS;
      await s.tick();
    } else s.wakes.dismiss(s.wakes.list()[0]!.id);
    await s.read(B2);
    assert.deepEqual(
      [s.of("beta:b2").map((w) => w[0]), (s.db.prepare("SELECT state FROM team_wake_causes WHERE subject = 'o1'").get() as { state: string }).state],
      [[end === "dismissed" ? "uncertain" : end], "seen"],
      end,
    );
  }
});

test("a wake-up that can't be sent never holds up one that can: a leader that moved to another project is asked for that project's plan", async () => {
  const s = setup();
  const { run: runA } = await s.started();
  const awayAs = who("alpha", "a1", P2);
  s.alpha.state.turn.a1 = true;
  await s.tick();
  const [slot] = s.wakes.list();
  assert.deepEqual(s.of("alpha:a1"), [["waiting", "busy", `plan-requested:${runA.id}`]]);
  // The session moves to project two, and the owner makes it the leader of a run there.
  s.alpha.sessions.a1 = P2;
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const leaderB = (await s.claims.designate(s.ids.P2, "alpha:a1", "leader-2")).designation;
  const runB = s.runs.start(s.ids.P2, { goal: GOAL, leader: leaderB });
  assert.equal(s.runs.run(runA.id)!.leaderSession, "alpha:a1");
  await s.tick();
  // Neither can go while it is busy. It has one waiting wake-up, for one of them, and the owner can read both.
  assert.deepEqual(s.of("alpha:a1"), [["waiting", "busy", `plan-requested:${runA.id}`]]);
  assert.deepEqual(
    [runA.id, runB.id].map((id) => s.wakes.unsent(id).map((u) => `${u.recipient}:${u.cause.reason}`)),
    [[], ["alpha:a1:plan-requested"]],
  );
  s.alpha.state.turn.a1 = false;
  await s.tick();
  // That one wake-up is now for the run the session can be woken for, and goes. Project one's request keeps waiting.
  assert.deepEqual([s.of("alpha:a1"), s.wakes.list()[0]!.id], [[["sent", null, `plan-requested:${runB.id}`]], slot!.id]);
  assert.deepEqual([s.alpha.dispatched.length, s.used(runB.id), s.used(runA.id)], [1, 1, 0]);
  assert.deepEqual(
    s.wakes.unsent(runA.id).map((u) => `${u.recipient}:${u.cause.reason}`),
    ["alpha:a1:plan-requested"],
  );
  assert.deepEqual(s.wakes.unsent(runB.id), []);
  await s.read(awayAs);
  await s.tick();
  // While it stays away, project one's request is held and says why. It spends nothing.
  assert.deepEqual([s.of("alpha:a1").at(-1), s.used(runA.id)], [["waiting", "not-permitted", `plan-requested:${runA.id}`], 0]);
  // And a new event in project two isn't held up by it, however long it has waited.
  s.wakes.arise({ reason: "review-ready", subject: "p9" }, "alpha:a1", runB.id);
  await s.tick();
  assert.deepEqual([s.of("alpha:a1").at(-1), s.used(runB.id), s.alpha.dispatched.length], [["sent", null, "review-ready:p9"], 2, 2]);
  await s.read(awayAs);
  // Back in project one, it is asked for that plan.
  s.alpha.sessions.a1 = P1;
  await s.tick();
  assert.deepEqual([s.of("alpha:a1").at(-1), s.used(runA.id)], [["sent", null, `plan-requested:${runA.id}`], 1]);
});

test("one run's pause, limit, grouping or refusals never hold another run's wake-up to the same session", async () => {
  const holds: Array<{ name: string; hold: (s: ReturnType<typeof setup>, runA: string) => void | Promise<void> }> = [
    { name: "paused", hold: (s, runA) => void s.runs.pause(runA) },
    {
      name: "turn-limit",
      hold: async (s, runA) => {
        // Project one's run has used its only turn on another session.
        s.wakes.arise(offer("o0"), "alpha:a2", runA);
        s.alpha.state.turn.a1 = true;
        await s.tick();
        s.alpha.state.turn.a1 = false;
        assert.equal(s.runs.setLimit(runA, 1).turnsUsed, 1);
      },
    },
    {
      name: "refused a moment ago",
      hold: async (s) => {
        s.alpha.state.next = "refused";
        await s.tick();
        s.alpha.state.next = "queued";
        assert.equal(s.of("alpha:a1")[0]![0], "refused");
      },
    },
  ];
  for (const each of holds) {
    const s = setup();
    const { run: runA } = await s.started();
    await each.hold(s, runA.id);
    // The same session leads a run in project two, and is there now. Project one's request is the older of the two.
    s.alpha.sessions.a1 = P2;
    s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
    const leaderB = (await s.claims.designate(s.ids.P2, "alpha:a1", "leader-2")).designation;
    const runB = s.runs.start(s.ids.P2, { goal: GOAL, leader: leaderB });
    await s.tick();
    assert.deepEqual(s.of("alpha:a1").at(-1), ["sent", null, `plan-requested:${runB.id}`], each.name);
    assert.equal(s.used(runB.id), 1, each.name);
  }
});

test("causes that no longer stand in one run don't keep the session's wake-up from another run", async () => {
  const s = setup();
  const { run: runA } = await s.settled();
  s.beta.state.turn.b2 = true;
  s.wakes.arise(offer("o1"), "beta:b2", runA.id);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["waiting", "busy", "task-offered:o1"]]);
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  s.beta.sessions.b2 = P2;
  const runB = s.runs.start(s.ids.P2, { goal: GOAL, leader: (await s.claims.designate(s.ids.P2, "beta:b1", "leader-2")).designation });
  s.wakes.arise(offer("o2"), "beta:b2", runB.id);
  s.gone.add("o1");
  s.beta.state.turn.b2 = false;
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o2"]]);
  // With nothing left anywhere, the waiting wake-up is cancelled.
  await s.read(who("beta", "b2", P2));
  s.beta.state.turn.b2 = true;
  s.wakes.arise(offer("o3"), "beta:b2", runB.id);
  await s.tick();
  s.gone.add("o3");
  await s.tick();
  assert.deepEqual(s.of("beta:b2").at(-1), ["cancelled", null, ""]);
});

test("a read settles a cause only if that answer showed it: a leader that reads before the first pass is still asked for the plan", async () => {
  const s = setup({ tasks: false });
  const { run } = await s.started();
  // These claims are given no plans, so the answer shows nothing of the run: no run, no goal, no plan request.
  const answer = await s.read(A1);
  assert.ok(!JSON.stringify(answer).includes(run.id) && !JSON.stringify(answer).includes("zebra"));
  assert.deepEqual(
    s.db
      .prepare("SELECT reason, state FROM team_wake_causes")
      .all()
      .map((r) => ({ ...r })),
    [{ reason: "plan-requested", state: "waiting" }],
  );
  await s.tick();
  assert.deepEqual([s.of("alpha:a1"), s.alpha.dispatched.length, s.used(run.id)], [[["sent", null, `plan-requested:${run.id}`]], 1, 1]);
  // Its read afterwards answers the wake-up. The request is not marked seen, and it is not sent a second time.
  await s.read(A1);
  assert.equal(s.of("alpha:a1")[0]![0], "answered");
  assert.equal((s.db.prepare("SELECT state FROM team_wake_causes").get() as { state: string }).state, "sent");
  s.time.now += UNANSWERED_MS * 2;
  for (let i = 0; i < 3; i++) await s.tick();
  assert.deepEqual([s.alpha.dispatched.length, s.used(run.id)], [1, 1]);
  assert.deepEqual([s.wakes.shows.has("plan-requested"), s.wakes.shows.has("task-offered")], [false, true]);
  assert.throws(() => s.wakes.shows.register("task-offered", () => true), /already decided/);

  // A worker's causes: the one the answer showed is settled, the one it didn't still gets its wake-up.
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  s.hidden.add("o2");
  await s.read(B2);
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length], [[["sent", null, "task-offered:o2"]], 1]);
  // Where the answer shows the run to its leader, it settles the plan request.
  const later = setup({ showsPlan: true });
  const next = await later.started();
  await later.read(A1);
  await later.tick();
  assert.deepEqual([later.of("alpha:a1"), later.alpha.dispatched.length, later.used(next.run.id)], [[], 0, 0]);
});

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };
const schemaOf = (db: Db): SchemaObject[] =>
  (db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as unknown as SchemaObject[]).map(
    (o) => ({ ...o }),
  );

/**
 * What each earlier milestone's own migration does, kept in a file made from that milestone's own source
 * (test/fixtures/team-base-schema.ts). Built from this branch's list instead, a migration changed in place here would
 * make the old ledger as well, and the upgrade would look right.
 */
const TEAM_STEPS = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "team-base-schema.json"), "utf8")) as {
  after: number;
  steps: Array<{ version: number; base: string; statements: string[] }>;
};
/** A ledger as the milestone whose migration has this number left it: the released migrations, then the milestones' own. */
const ledgerAt = (file: string, version: number) => {
  const db = openDb(
    file,
    MIGRATIONS.filter((m) => m.version <= TEAM_STEPS.after),
  );
  for (const step of TEAM_STEPS.steps) if (step.version <= version) for (const sql of step.statements) db.exec(sql);
  db.exec(`PRAGMA user_version = ${version}`);
  return db;
};

for (const { version } of TEAM_STEPS.steps) {
  test(`a ledger made by the milestones' own migrations, up to ${version}, upgrades to exactly what a new ledger is, and keeps what it holds`, async () => {
    const dir = mkdtempSync(join(root, `from-${version}-`));
    const file = join(dir, "ledger.db");
    const old = ledgerAt(file, version);
    try {
      assert.equal(old.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'team_wakes'").get(), undefined);
      // A turn has ended in it, and another begins in the same millisecond, each with its client's own id.
      old
        .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, turn_id, closed_by) VALUES ('codex:x', 5, ?, ?, ?, ?)")
        .run(6, "finished", "t-1", "log");
      if (version >= 40) old.exec("UPDATE team_pause SET paused = 1, at = 7");
    } finally {
      old.close();
    }

    const db = openDb(file);
    try {
      assert.equal(Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), SCHEMA_VERSION);
      assert.deepEqual(schemaOf(db), schemaOf(openDb(":memory:")), "an upgraded ledger and a new one differ: a migration below this one was changed in place");
      db.prepare("INSERT INTO turn_records(session, started_at, turn_id) VALUES ('codex:x', 5, 't-2')").run();
      assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM turn_records WHERE session = 'codex:x'").get() as { n: number }).n), 2);
      assert.equal(Number((db.prepare("SELECT paused FROM team_pause").get() as { paused: number }).paused), version >= 40 ? 1 : 0);
      // And it works there: a run started after the upgrade asks its leader for a plan. The turn that was open has no
      // folder, so until its session's client has been asked it may be in the leader's.
      db.exec("UPDATE team_pause SET paused = 0, at = 8");
      const s = setup({ db });
      const { run } = await s.started();
      await s.tick();
      assert.deepEqual(
        s.wakes.list().map((w) => [w.recipient, w.hold, w.heldBy]),
        [["alpha:a1", "folder-busy", "codex:x"]],
      );
      s.wakes.heard("codex:x", 5, "unknown");
      await s.tick();
      assert.deepEqual([s.of("alpha:a1"), s.used(run.id)], [[["sent", null, `plan-requested:${run.id}`]], 1]);
    } finally {
      db.close();
    }
  });
}

test("milestone 6's own migration only adds: its tables, triggers on a run's, the messages' and the reviews' tables that write only them, the folder of a turn, and when the message a run was charged for left", () => {
  const db = ledgerAt(join(mkdtempSync(join(root, "adds-")), "ledger.db"), WAKES.version - 1);
  const had = schemaOf(db);
  assert.deepEqual(
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= WAKES.version),
    ),
    [WAKES.version],
  );
  const now = schemaOf(db);
  db.close();
  const added = now.filter((o) => !had.some((h) => h.type === o.type && h.name === o.name));
  const kept = now.filter((o) => !added.includes(o));
  const columns: Record<string, [now: string, before: string]> = {
    turn_records: ["late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)), folder TEXT,", "late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),"],
    team_turns: ["reserved_at INTEGER NOT NULL, settled_at INTEGER, handed_at INTEGER,", "reserved_at INTEGER NOT NULL, settled_at INTEGER,"],
  };
  const without = (o: SchemaObject) => (o.type === "table" && columns[o.name] ? { ...o, sql: String(o.sql).replace(...columns[o.name]!) } : o);
  assert.deepEqual(kept.map(without), had);
  assert.deepEqual(
    kept.filter((o) => without(o).sql !== o.sql).map((o) => o.name),
    ["team_turns", "turn_records"],
    "the one column on each of two tables of an earlier version",
  );
  // Also the level a verdict was given at (`team_review_levels`): the migration that is still open took it in.
  assert.ok(added.length > 0 && added.every((o) => /^team_(wake|stalls|blockers|review_levels)/.test(o.name)));
  const elsewhere = added.filter((o) => o.type === "trigger" && !/^team_(wake|stalls|blockers|review_levels)/.test(o.tbl_name));
  for (const o of elsewhere)
    for (const [, table] of String(o.sql).matchAll(/\b(?:UPDATE(?! OF)|INSERT INTO|DELETE FROM)\s+(\w+)/g))
      assert.match(table!, /^team_(wake|stalls|blockers|review_levels)/, o.name);
  assert.deepEqual(elsewhere.map((o) => [o.name, o.tbl_name]).sort(), [
    ["team_blockers_answered_at_once", "agent_messages"],
    ["team_blockers_answered_later", "agent_messages"],
    ["team_blockers_delivered", "agent_messages"],
    ["team_blockers_message", "agent_messages"],
    ["team_blockers_message_gone", "agent_messages"],
    ["team_blockers_owner_answered_at_once", "agent_messages"],
    ["team_blockers_owner_answered_later", "agent_messages"],
    ["team_review_levels_given", "work_reviews"],
    ["team_wakes_leader_changed", "team_runs"],
    ["team_wakes_run_ended", "team_runs"],
    ["team_wakes_run_started", "team_runs"],
    ["team_wakes_turn_folder", "turn_records"],
  ]);
});

// ---- one turn at a time in a folder ----

/** Where each session works, as its log and its client both say. */
const works = (s: ReturnType<typeof setup>, places: Record<string, string>) => {
  for (const [key, cwd] of Object.entries(places)) {
    const [agent, id] = key.split(":") as ["alpha" | "beta", string];
    s.db
      .prepare("INSERT INTO sessions(key, agent, session_id, cwd) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET cwd = excluded.cwd")
      .run(key, agent, id, cwd);
    s[agent].sessions[id] = cwd;
  }
};
const turnOf = (s: ReturnType<typeof setup>, session: string) => {
  const { lastInsertRowid } = s.db
    .prepare("INSERT INTO turn_records(session, started_at, folder) VALUES (?, ?, (SELECT cwd FROM sessions WHERE key = ?))")
    .run(session, s.time.now, session);
  return () => s.db.prepare("UPDATE turn_records SET ended_at = ?, ended = 'finished', closed_by = 'log' WHERE id = ?").run(s.time.now, lastInsertRowid);
};
/** A turn of a session's that is over already, and how its provider ended it. */
const stoppedTurn = (s: ReturnType<typeof setup>, session: string, ended: "usage-limit" | "error" | "finished") => {
  s.db
    .prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by) VALUES (?, ?, ?, ?, 'log')")
    .run(session, s.time.now - 1000, s.time.now - 500, ended);
};

test("a wake-up waits while another session has its turn in the recipient's folder, says which, and goes when that turn ends", async () => {
  const s = setup();
  const { run } = await s.settled();
  // The same folder as the measurement of a turn's changes sees it: whatever its slashes and capitals.
  works(s, { "alpha:a1": P2, "alpha:a2": P1.replaceAll("\\", "/").toUpperCase(), "beta:b2": P1, "beta:b1": P2 });
  const [elsewhere, there] = [turnOf(s, "beta:b1"), turnOf(s, "alpha:a2")];
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  const [wake] = s.wakes.list();
  assert.deepEqual([wake!.state, wake!.hold, wake!.heldBy, s.beta.dispatched.length, s.used(run.id)], ["waiting", "folder-busy", "alpha:a2", 0, 1]);
  // Anything else that holds it is what the owner reads first.
  s.beta.state.blocked = "Nothing left to use.";
  await s.tick();
  assert.deepEqual([s.wakes.list()[0]!.hold, s.wakes.list()[0]!.heldBy], ["billing", null]);
  s.beta.state.blocked = undefined;
  there();
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.used(run.id)], [[["sent", null, "task-offered:o1"]], 2]);
  elsewhere();
});

test("an open turn has the folder it began in as well as the one its session is in by now, and one whose start isn't known counts anywhere", async () => {
  const s = setup();
  const { run } = await s.settled();
  const elsewhere = own("elsewhere");
  works(s, { "alpha:a2": P1, "beta:b2": P1 });
  const over = turnOf(s, "alpha:a2");
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  const held = async () => {
    await s.tick();
    const [wake] = s.wakes.list();
    return [wake!.state, wake!.hold, wake!.heldBy];
  };
  const go = (session: string, cwd: string) => works(s, { [session]: cwd });
  assert.throws(() => s.db.prepare("UPDATE turn_records SET folder = ?").run(elsewhere), /never changes/);
  go("alpha:a2", elsewhere);
  assert.deepEqual(await held(), ["waiting", "folder-busy", "alpha:a2"], "the folder it began in");
  go("beta:b2", elsewhere);
  assert.deepEqual(await held(), ["waiting", "folder-busy", "alpha:a2"], "the folder it is in by now");
  go("beta:b2", P1);
  over();
  // A turn read from an old log says nothing of where it began: it can't be told to be elsewhere.
  s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES ('alpha:a2', ?)").run(s.time.now + 1);
  assert.deepEqual(await held(), ["waiting", "folder-busy", "alpha:a2"], "a turn whose folder isn't known");
  s.db.prepare("UPDATE turn_records SET ended_at = started_at, ended = 'unknown', closed_by = 'evidence' WHERE ended_at IS NULL").run();
  // Nor can one of a session no folder was ever known for: it is at work, and where nobody knows (ADR 0007, "If where
  // it began isn't known, it counts as being there").
  s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES ('beta:unknown', ?)").run(s.time.now + 2);
  assert.deepEqual(await held(), ["waiting", "folder-busy", "beta:unknown"]);
  // It holds that by its turn. A session that nothing shows at work holds nothing, whatever is known of it.
  s.db.prepare("UPDATE turn_records SET ended_at = started_at, ended = 'unknown', closed_by = 'evidence' WHERE ended_at IS NULL").run();
  assert.deepEqual(await held(), ["sent", null, null]);
});

test("a wake-up that waited twenty minutes for its handoff counts from when it left: what it was sent for, and the half hour it holds the folder for", async () => {
  const s = setup();
  const { run } = await s.settled();
  works(s, { "alpha:a2": P1, "beta:b2": P1 });
  const reserved = s.time.now;
  duringHandoff(s.alpha, () => {
    s.time.now += 20 * 60_000;
  });
  s.alpha.state.next = "uncertain";
  s.wakes.arise(offer("o1"), "alpha:a2", run.id);
  await s.tick();
  const left = s.time.now;
  assert.ok(left - reserved >= 20 * 60_000);
  assert.equal(s.of("alpha:a2")[0]![0], "uncertain");
  const { at } = s.wakes.told({ reason: "task-offered", record: "o1" }, "alpha:a2", run.id)!;
  assert.ok(left - at < 1000, `told ${left - at} ms before it left`);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  s.time.now += 20 * 60_000;
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["waiting", "folder-busy", "task-offered:o2"]]);
  s.time.now += 10 * 60_000;
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o2"]]);
});

test("a turn at work of which no folder is known holds a wake-up for half an hour at most, like any other", async () => {
  const s = setup();
  const { run } = await s.settled();
  works(s, { "beta:b2": P1 });
  s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES ('beta:unknown', ?)").run(s.time.now);
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.wakes.list()[0]!.heldBy], [[["waiting", "folder-busy", "task-offered:o1"]], "beta:unknown"]);
  for (const [ms, sent] of [
    [FOLDER_BUSY_MS - 1000, 0],
    [1000, 1],
  ] as const) {
    s.time.now += ms;
    // Its client says all the time that it is in that turn.
    saysBusy(s, "beta:unknown");
    await s.tick();
    assert.equal(s.beta.dispatched.length, sent);
  }
});

test("another session's turn in the folder holds a wake-up for half an hour at most, from when nothing else did", async () => {
  const s = setup();
  const { run } = await s.settled();
  works(s, { "alpha:a2": P1, "beta:b2": P1 });
  turnOf(s, "alpha:a2");
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.beta.state.turn.b2 = true;
  await s.tick();
  assert.equal(s.of("beta:b2")[0]![1], "busy");
  // The time it was busy itself doesn't count.
  s.time.now += FOLDER_BUSY_MS;
  s.beta.state.turn.b2 = false;
  saysBusy(s, "alpha:a2");
  await s.tick();
  assert.equal(s.of("beta:b2")[0]![1], "folder-busy");
  s.time.now += FOLDER_BUSY_MS - 1000;
  saysBusy(s, "alpha:a2");
  await s.tick();
  assert.deepEqual([s.of("beta:b2")[0]![1], s.beta.dispatched.length], ["folder-busy", 0]);
  s.time.now += 1000;
  await s.tick();
  assert.deepEqual([s.of("beta:b2"), s.beta.dispatched.length], [[["sent", null, "task-offered:o1"]], 1]);
});

test("two wake-ups decided in one pass for one folder count each other: the second waits until the first has had its turn", async () => {
  const s = setup();
  const { run } = await s.settled();
  works(s, { "alpha:a2": P1, "beta:b2": P1 });
  s.wakes.arise(offer("o1"), "alpha:a2", run.id);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual([s.of("alpha:a2"), s.of("beta:b2")], [[["sent", null, "task-offered:o1"]], [["waiting", "folder-busy", "task-offered:o2"]]]);
  assert.equal(s.wakes.list().find((w) => w.recipient === "beta:b2")!.heldBy, "alpha:a2");
  const over = turnOf(s, "alpha:a2");
  await s.read(A2);
  await s.tick();
  assert.equal(s.of("beta:b2")[0]![1], "folder-busy", "it has read its tasks, and is at work on them");
  over();
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o2"]]);
});

test("the folder a run was charged for is the recipient's until its turn is over, also where neither its client nor its log names one", async () => {
  const s = setup();
  const { run } = await s.settled();
  // Its client lists it in the folder now, and nothing says so again: no folderNow, and no session in the ledger.
  s.alpha.sessions.a2 = P1;
  delete s.alpha.integration.sessions!.folderNow;
  works(s, { "beta:b2": P1 });
  s.wakes.arise(offer("o1"), "alpha:a2", run.id);
  await s.tick();
  assert.deepEqual(s.of("alpha:a2"), [["sent", null, "task-offered:o1"]]);
  assert.equal(s.db.prepare("SELECT cwd FROM sessions WHERE key = 'alpha:a2'").get(), undefined);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual(
    [s.of("beta:b2"), s.wakes.list().find((w) => w.recipient === "beta:b2")!.heldBy],
    [[["waiting", "folder-busy", "task-offered:o2"]], "alpha:a2"],
  );
  const over = turnOf(s, "alpha:a2");
  await s.tick();
  assert.equal(s.of("beta:b2")[0]![1], "folder-busy", "its turn began, and where isn't known");
  over();
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o2"]]);
});

/** The other names of a folder: a link to it, and its short 8.3 name where the volume keeps one, as TEMP is given on some computers. */
function otherNames(path: string): string[] {
  const link = `${path}-link`;
  symlinkSync(path, link, "junction");
  if (process.platform !== "win32") return [link];
  const short = execSync(`for %I in ("${path}") do @echo %~sI`, { encoding: "utf8" }).trim();
  return short.toLowerCase() === path.toLowerCase() ? [link] : [link, short];
}

test("a folder reached by another name is the same folder: its short name, or a link to it", async () => {
  const long = realpathSync.native(own("one-folder-with-many-names"));
  const beside = realpathSync.native(own("one-folder-with-many-names-beside"));
  for (const other of otherNames(long))
    for (const [theirs, mine] of [
      [long, other],
      [other, long],
    ] as const) {
      const said = `${theirs} and ${mine}`;
      // Another session has its turn there.
      const s = setup();
      const { run } = await s.settled();
      works(s, { "alpha:a2": theirs, "beta:b2": mine });
      const over = turnOf(s, "alpha:a2");
      s.wakes.arise(offer("o1"), "beta:b2", run.id);
      await s.tick();
      assert.deepEqual([s.of("beta:b2"), s.wakes.list()[0]!.heldBy], [[["waiting", "folder-busy", "task-offered:o1"]], "alpha:a2"], said);
      over();
      await s.tick();
      assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o1"]], said);
      // Another was just woken there, and only the run's count of its turn says where.
      const w = setup();
      const second = await w.settled();
      w.alpha.sessions.a2 = theirs;
      delete w.alpha.integration.sessions!.folderNow;
      works(w, { "beta:b2": mine });
      w.wakes.arise(offer("o1"), "alpha:a2", second.run.id);
      await w.tick();
      w.wakes.arise(offer("o2"), "beta:b2", second.run.id);
      await w.tick();
      assert.deepEqual(
        [w.of("alpha:a2"), w.of("beta:b2")],
        [[["sent", null, "task-offered:o1"]], [["waiting", "folder-busy", "task-offered:o2"]]],
        `${said}, just woken`,
      );
      // The folder beside it, whose name begins the same, is another one.
      const b = setup();
      const third = await b.settled();
      works(b, { "alpha:a2": theirs, "beta:b2": beside });
      turnOf(b, "alpha:a2");
      b.wakes.arise(offer("o1"), "beta:b2", third.run.id);
      await b.tick();
      assert.deepEqual(b.of("beta:b2"), [["sent", null, "task-offered:o1"]], `${theirs} and ${beside}`);
    }
});

test("a turn that begins in the folder while a wake-up waits for billing stops it at the last look, and its turn comes back", async () => {
  const s = setup();
  const { run } = await s.settled();
  works(s, { "alpha:a2": P1, "beta:b2": P1 });
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  let over = () => {};
  s.beta.state.during = () => {
    over = turnOf(s, "alpha:a2");
  };
  await s.tick();
  s.beta.state.during = null;
  assert.deepEqual([s.of("beta:b2")[0], s.beta.dispatched.length, s.used(run.id)], [["refused", null, "task-offered:o1"], 0, 1]);
  s.time.now += REFUSED_RETRY_MS;
  await s.tick();
  assert.equal(s.of("beta:b2")[1]![1], "folder-busy");
  over();
  await s.tick();
  assert.deepEqual([s.of("beta:b2")[1], s.used(run.id)], [["sent", null, "task-offered:o1"], 2]);
});

// ---- what a session is told of again ----

test("a cause that stopped standing before anyone was told waits again when it stands again; one its recipient was told of doesn't", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.gone.add("o1");
  await s.tick();
  assert.deepEqual(s.wakes.told({ reason: "task-offered", record: "o1" }, "beta:b2", run.id)!.state, "withdrawn");
  s.gone.delete("o1");
  assert.deepEqual(s.wakes.arise(offer("o1"), "beta:b2", run.id), { arisen: true, renewed: true });
  assert.equal(s.wakes.told({ reason: "task-offered", record: "o1" }, "beta:b2", run.id)!.state, "coming");
  await s.tick();
  assert.equal(s.wakes.told({ reason: "task-offered", record: "o1" }, "beta:b2", run.id)!.state, "coming");
  await s.read(B2);
  const told = s.wakes.told({ reason: "task-offered", record: "o1" }, "beta:b2", run.id)!;
  assert.deepEqual([told.state, told.turn], ["told", null]);
  assert.deepEqual(s.wakes.arise(offer("o1"), "beta:b2", run.id), { arisen: false, why: "repeat" });
  assert.equal(s.wakes.told({ reason: "task-offered", record: "o1" }, "alpha:a2", run.id), null, "another session's is none of it");
});

test("a turn of the recipient's own renews a cause once, and its wake-up waits for the minute unless something else goes sooner", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  await s.read(B2);
  const at = s.time.now;
  const again = (turn: number) =>
    s.wakes.arise(offer("o1"), "beta:b2", run.id, { attempt: turnAct("beta:b2", turn), notBefore: at + TEAM_DEFAULTS.askAgainMs });
  assert.deepEqual(again(7), { arisen: true, renewed: true });
  await s.tick();
  assert.deepEqual(s.of("beta:b2").at(-1), ["waiting", "grouping", "task-offered:o1"]);
  // A new event goes at its own time, and takes it along.
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual(s.of("beta:b2").at(-1), ["sent", null, "task-offered:o1 task-offered:o2"]);
  await s.read(B2);
  assert.equal(s.wakes.told({ reason: "task-offered", record: "o1" }, "beta:b2", run.id)!.turn, 7);
  assert.deepEqual(again(7), { arisen: false, why: "attempt-used" });
  assert.deepEqual(again(8), { arisen: true, renewed: true });
  await s.tick();
  assert.equal(s.of("beta:b2").at(-1)![1], "grouping");
  s.time.now = at + TEAM_DEFAULTS.askAgainMs;
  await s.tick();
  assert.deepEqual(s.of("beta:b2").at(-1), ["sent", null, "task-offered:o1"]);
  // Of the leader's own reasons only the plan it is asked for can be renewed by a turn.
  assert.throws(() => s.wakes.arise({ reason: "task-done", subject: "t1" }, null, run.id, { attempt: turnAct("alpha:a1", 9) }), /attempt/);
  const plan = () => s.wakes.arise({ reason: "plan-requested", subject: run.id }, null, run.id, { attempt: turnAct("alpha:a1", 9) });
  assert.deepEqual(
    [plan(), plan()],
    [
      { arisen: true, renewed: true },
      { arisen: false, why: "standing" },
    ],
  );
});

test("a repeat that says its event can be told sooner moves a waiting cause's time, only ever sooner, and no other repeat moves any", async () => {
  const s = setup();
  const { run } = await s.settled();
  const at = s.time.now;
  const time = (subject: string) =>
    (s.db.prepare("SELECT not_before, state FROM team_wake_causes WHERE subject = ?").get(subject) as { not_before: number | null; state: string }).not_before;
  const repeat = (subject: string, opts: { notBefore?: number; sooner?: boolean }) => s.wakes.arise(offer(subject), "beta:b2", run.id, opts);
  // An event that can be told in an hour, as a wait that is due then, and one with a backoff of its own.
  repeat("o1", { notBefore: at + 3_600_000 });
  repeat("o2", { notBefore: at + 3_600_000 });
  // Repeats as they always came: with the same time, a later one, an earlier one, or none. Its time stays.
  for (const opts of [{ notBefore: at + 3_600_000 }, { notBefore: at + 7_200_000 }, { notBefore: at + 1000 }, {}])
    assert.deepEqual(repeat("o2", opts), { arisen: false, why: "repeat" });
  assert.equal(time("o2"), at + 3_600_000, "a backoff nobody said is over is kept");
  // One that says so: sooner, and never later again.
  assert.deepEqual(repeat("o1", { notBefore: at + 7_200_000, sooner: true }), { arisen: false, why: "repeat" });
  assert.equal(time("o1"), at + 3_600_000, "only ever sooner");
  assert.deepEqual(repeat("o1", { notBefore: at + 1000, sooner: true }), { arisen: false, why: "repeat" }, "it is the same cause");
  assert.deepEqual([time("o1"), time("o2")], [at + 1000, at + 3_600_000], "and no other cause's time moved");
  s.time.now = at + 1000;
  await s.tick();
  assert.deepEqual(s.of("beta:b2").at(-1), ["sent", null, "task-offered:o1 task-offered:o2"], "it goes at its new time, and takes along what waits, as always");
  // Once somebody was told, nothing moves: only what the recipient itself did renews a cause.
  assert.deepEqual(repeat("o1", { notBefore: at, sooner: true }), { arisen: false, why: "repeat" });
  assert.equal(time("o1"), at + 1000);
  // A turn of the recipient's own raises it again, with that turn's minute. That is no time the event arose with, and
  // no result shortens it.
  await s.read(B2);
  const minute = s.time.now + TEAM_DEFAULTS.askAgainMs;
  assert.deepEqual(s.wakes.arise(offer("o1"), "beta:b2", run.id, { attempt: turnAct("beta:b2", 7), notBefore: minute }), { arisen: true, renewed: true });
  assert.deepEqual(repeat("o1", { notBefore: at, sooner: true }), { arisen: false, why: "repeat" });
  assert.equal(time("o1"), minute, "the minute after its own turn is kept");
});

test("a dismissal raises what still stands again, once, and nothing that no longer does", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.beta.state.next = "uncertain";
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["uncertain", null, "task-offered:o1 task-offered:o2"]]);
  s.gone.add("o2");
  s.beta.state.next = "queued";
  const [first] = s.wakes.list();
  s.wakes.dismiss(first!.id);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [
    ["uncertain", null, "task-offered:o1 task-offered:o2"],
    ["sent", null, "task-offered:o1"],
  ]);
  assert.equal(
    code(() => s.wakes.dismiss(first!.id)),
    "wake-not-uncertain",
  );
  await s.read(B2);
  await s.tick();
  assert.deepEqual([s.of("beta:b2").length, s.beta.dispatched.length], [2, 2]);
  // A run that ended has nothing left to raise.
  s.beta.state.next = "uncertain";
  s.wakes.arise(offer("o3"), "beta:b2", run.id);
  await s.tick();
  s.runs.stop(run.id);
  s.wakes.dismiss(s.wakes.list().find((w) => w.state === "uncertain" && w.settledAt === null)!.id);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_wake_causes WHERE state = 'waiting'"), 0);
});

// ---- the owner's routes ----

/** A hundred and more wake-ups that finished after everything before them. */
function finishedSince(s: ReturnType<typeof setup>, run: string, n = 120) {
  const at = s.time.now + 1000;
  for (let i = 0; i < n; i++) {
    s.db.prepare("INSERT INTO team_wakes(id, run, recipient, state, created_at) VALUES (?, ?, 'alpha:a2', 'waiting', ?)").run(`w-new-${i}`, run, at + i);
    s.db.prepare("UPDATE team_wakes SET state = 'cancelled', settled_at = ? WHERE id = ?").run(at + i, `w-new-${i}`);
  }
}

test("whatever is still outstanding is always listed: only finished wake-ups count towards the limit, in every view that holds it", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.beta.state.next = "uncertain";
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  s.wakes.arise(offer("o2"), "beta:b2", run.id);
  await s.tick();
  const both = [
    ["uncertain", null, "task-offered:o1"],
    ["waiting", "outstanding", "task-offered:o2"],
  ];
  assert.deepEqual(s.of("beta:b2"), both);
  finishedSince(s, run.id);
  for (const filter of [{}, { run: run.id }, { project: s.ids.P1 }]) {
    const listed = s.wakes.list(filter);
    const open = listed.filter((w) => w.recipient === "beta:b2").reverse();
    assert.deepEqual(
      open.map((w) => [w.state, w.hold, w.causes.map((c) => `${c.reason}:${c.subject}`).join(" ")]),
      both,
      JSON.stringify(filter),
    );
    assert.equal(listed.filter((w) => w.settledAt !== null).length, 100, "the newest of the finished ones");
    const at = listed.map((w) => w.createdAt);
    assert.deepEqual(
      at,
      at.toSorted((a, b) => b - a),
      "newest first",
    );
  }
  assert.equal(s.wakes.list({}, 1).length, 3);
  // The run it went for ended, and the project's next run wants the session. What holds that is listed with it.
  s.runs.stop(run.id);
  const next = s.runs.start(s.ids.P1, { goal: GOAL, leader: run.leader! });
  s.wakes.arise(offer("o3"), "beta:b2", next.id);
  await s.tick();
  assert.deepEqual(
    s.wakes
      .list({ run: next.id })
      .filter((w) => w.recipient === "beta:b2")
      .map((w) => [w.run === next.id, w.state, w.hold]),
    [
      [true, "waiting", "outstanding"],
      [false, "uncertain", null],
    ],
  );
  s.wakes.dismiss(s.wakes.list({ run: next.id }).find((w) => w.state === "uncertain")!.id);
  s.beta.state.next = "queued";
  await s.tick();
  assert.deepEqual(
    s.wakes
      .list({ run: next.id })
      .filter((w) => w.recipient === "beta:b2")
      .map((w) => [w.run === next.id, w.state]),
    [[true, "sent"]],
    "once dismissed it holds nothing, and is another run's",
  );
  s.db.close();
});

test("the workbench routes: the owner reads wake-ups with their causes, holds and billing, and dismisses an uncertain one; nobody else", async () => {
  const s = setup();
  const { run } = await s.started();
  s.alpha.state.next = "uncertain";
  await s.tick();
  s.wakes.arise({ reason: "review-ready", subject: "p1", task: "t1" }, "alpha:a1", run.id);
  await s.tick();
  const port = await freePort();
  const dataDir = mkdtempSync(join(root, "http-"));
  const server = startServer({
    db: s.db,
    engine: new Engine(s.db, []),
    requests: new Requests(),
    webDir: join(root, "no-web"),
    dataDir,
    port,
    integrations: new Integrations(),
    workingState: s.ws,
    workClaims: s.claims,
    teamRuns: s.runs,
    teamWakes: s.wakes,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((done) => server.once("listening", done));
  const base = `http://127.0.0.1:${port}`;
  type Listed = {
    wakes: Array<{ id: string; state: string; hold: string | null; recipient: string; causes: WakeCause[]; settledAt: number | null }>;
    unsent: Array<{ recipient: string | null; cause: WakeCause }>;
    billing: unknown[];
  };
  const get = async (query: string, init = wb()) => {
    const res = await fetch(`${base}/api/v1/working-state/wakes${query}`, init);
    return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("json") ? ((await res.json()) as Listed) : null };
  };
  const post = async (body: unknown, init = wb()) => {
    const res = await fetch(`${base}/api/v1/working-state/wakes`, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (res.headers.get("content-type") ?? "").includes("json")
        ? ((await res.json()) as { ok?: boolean; code?: string; result?: { state: string; settledAt: number | null } })
        : {},
    };
  };
  try {
    const listed = (await get(`?run=${encodeURIComponent(run.id)}`)).body!;
    assert.deepEqual(
      listed.wakes.map((w) => [w.recipient, w.state, w.hold, w.causes.map((c) => c.reason)]),
      [
        ["alpha:a1", "waiting", "outstanding", ["review-ready"]],
        ["alpha:a1", "uncertain", null, ["plan-requested"]],
      ],
    );
    assert.deepEqual(
      [listed.unsent, listed.billing],
      [
        [],
        [
          { agent: "alpha", name: "alpha", refuses: null },
          { agent: "beta", name: "beta", refuses: null },
        ],
      ],
    );
    assert.equal((await get(`?project=${encodeURIComponent(s.ids.P1)}`)).body!.wakes.length, 2);
    finishedSince(s, run.id);
    for (const query of ["", `?run=${encodeURIComponent(run.id)}`, `?project=${encodeURIComponent(s.ids.P1)}`]) {
      const now = (await get(query)).body!.wakes;
      assert.deepEqual(
        [now.length, now.filter((w) => w.state === "uncertain" || w.state === "waiting").map((w) => w.id)],
        [102, listed.wakes.map((w) => w.id)],
      );
    }
    assert.deepEqual((await get(`?project=${encodeURIComponent(s.ids.P2)}`)).body!.wakes, []);
    const [held, uncertain] = listed.wakes;
    assert.deepEqual(
      [(await post({ action: "dismiss", wake: held!.id })).status, (await post({ action: "dismiss", wake: held!.id })).body.code],
      [409, "wake-not-uncertain"],
    );
    assert.deepEqual([(await post({ action: "dismiss" })).body.code, (await post({ action: "send", wake: uncertain!.id })).status], ["wake-unknown", 400]);
    // Not the owner: no key, nothing read and nothing dismissed.
    const stranger = await post({ action: "dismiss", wake: uncertain!.id }, {});
    assert.ok(stranger.status === 401 || stranger.status === 403, `refused without the workbench key (${stranger.status})`);
    const peek = await get("", {});
    assert.ok(peek.status === 401 || peek.status === 403, `not read without the workbench key (${peek.status})`);
    assert.equal(s.wakes.wake(uncertain!.id)!.settledAt, null);
    const dismissed = await post({ action: "dismiss", wake: uncertain!.id });
    assert.deepEqual([dismissed.status, dismissed.body.result?.state, dismissed.body.result?.settledAt !== null], [200, "uncertain", true]);
    // A server that was never given wake-ups answers the owner's existing run route with the same bytes, and has no
    // wake-up route at all.
    const otherPort = await freePort();
    const without = startServer({
      db: s.db,
      engine: new Engine(s.db, []),
      requests: new Requests(),
      webDir: join(root, "no-web"),
      dataDir,
      port: otherPort,
      integrations: new Integrations(),
      workingState: s.ws,
      workClaims: s.claims,
      teamRuns: s.runs,
      workbenchKey: WORKBENCH_KEY,
      instance: WORKBENCH_INSTANCE,
    });
    await new Promise((done) => without.once("listening", done));
    try {
      const runs = (at: string) => fetch(`${at}/api/v1/working-state/runs`, wb()).then((r) => r.text());
      assert.equal(await runs(base), await runs(`http://127.0.0.1:${otherPort}`));
      const missing = await fetch(`http://127.0.0.1:${otherPort}/api/v1/working-state/wakes`, wb());
      assert.ok(missing.status === 404 || missing.status === 405, `no wake-up route (${missing.status})`);
    } finally {
      await new Promise((done) => without.close(done));
    }
    // No agent tool reads or changes a wake-up.
    assert.deepEqual(
      workingStateTools(s.claims)
        .map((t) => t.name)
        .filter((name) => /wake/i.test(name)),
      [],
    );
  } finally {
    await new Promise((done) => server.close(done));
  }
});

// ---- an open turn isn't work by itself ----

test("a session counts as working while its own log or a file beside it grows, and a time that lies ahead is no sign for good", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.readings.workingSessions = null;
  const names = ["codex:x1", "codex:x2", "codex:x3", "codex:x4"];
  const wrote = (session: string, mtime: number) => {
    s.db
      .prepare("INSERT INTO files(path, agent, mtime) VALUES (?, 'codex', ?) ON CONFLICT(path) DO UPDATE SET mtime = excluded.mtime")
      .run(`${session}-beside`, mtime);
    s.db.prepare("INSERT OR IGNORE INTO session_files(session, path, own) VALUES (?, ?, 0)").run(session, `${session}-beside`);
  };
  for (const session of names) s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES (?, ?)").run(session, s.time.now);
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  s.time.now += SIGN_OF_LIFE_MS * 3;
  // Nobody asked their clients: what is known is what they write.
  for (const session of names) wrote(session, s.time.now - SIGN_OF_LIFE_MS + 60_000);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["waiting", "sessions-working", "task-offered:o1"]]);
  for (const session of names) wrote(session, s.time.now + SIGN_OF_LIFE_MS * 100);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o1"]]);
});

test("a session that was woken while an old turn of it has no recorded end counts as about to work", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.readings.workingSessions = null;
  const names = ["b2", "b3", "b4", "b5", "b6"];
  for (const name of names) {
    s.beta.sessions[name] = own(name);
    s.db.prepare("INSERT INTO turn_records(session, started_at, idle_at) VALUES (?, ?, ?)").run(`beta:${name}`, s.time.now - 60_000, s.time.now);
    s.wakes.arise(offer(`for-${name}`), `beta:${name}`, run.id);
  }
  await s.tick();
  assert.deepEqual(
    names.map((name) => s.of(`beta:${name}`)[0]!.slice(0, 2)),
    [...Array(4).fill(["sent", null]), ["waiting", "sessions-working"]],
  );
  // The one that begins its turn is counted once: still four.
  s.db.prepare("UPDATE turn_records SET ended_at = started_at, ended = 'unknown', closed_by = 'next-start' WHERE session = 'beta:b2'").run();
  s.db.prepare("INSERT INTO turn_records(session, started_at) VALUES ('beta:b2', ?)").run(++s.time.now);
  await s.tick();
  assert.equal(s.beta.dispatched.length, 4);
});

test("an engine that starts takes an open turn for work until it has asked its client", async () => {
  const s = setup();
  const { run } = await s.settled();
  s.readings.workingSessions = null;
  const names = ["codex:x1", "codex:x2", "codex:x3", "codex:x4"];
  const began = s.time.now - SIGN_OF_LIFE_MS * 3;
  for (const session of names)
    s.db.prepare("INSERT INTO turn_records(session, started_at, folder) VALUES (?, ?, ?)").run(session, began, own(session.split(":")[1]!));
  s.wakes.arise(offer("o1"), "beta:b2", run.id);
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["waiting", "sessions-working", "task-offered:o1"]]);
  // What it said of an earlier turn of the session isn't an answer about this one.
  s.wakes.heard(names[0]!, began - 1, "unknown");
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["waiting", "sessions-working", "task-offered:o1"]]);
  s.wakes.heard(names[0]!, began, "unknown");
  await s.tick();
  assert.deepEqual(s.of("beta:b2"), [["sent", null, "task-offered:o1"]]);
});

// The project coordinator's order of workstreams (docs/adr/0012-project-coordinator-and-team-conversation.md,
// "Priority"). One slot, and runs that wait again as soon as they were served: the hardest case for a preference
// that must never become a share.
function rotating(count = 3) {
  const s = setup({ showsPlan: true, limits: () => ({ workingSessions: 1, freeMemoryMb: 512, leaderDigestMs: 0 }) });
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  s.alpha.sessions.a3 = own("a3");
  const people = [who("alpha", "a1", own("a1")), who("alpha", "a2", own("a2")), who("beta", "b2", own("b2")), who("alpha", "a3", own("a3"))].slice(0, count);
  const runs = people.map((p) => deliveryRun(s.db, s.ids.P1, `${p.agent}:${p.sessionId}`, 200));
  let more = 0;
  /** One pass with one slot: the run it admitted, by letter, which reads its tasks and at once has more waiting. */
  const slot = async () => {
    const before = runs.map((r) => s.used(r.id));
    await s.tick();
    const i = runs.findIndex((r, k) => s.used(r.id) > before[k]!);
    if (i < 0) return "-";
    await s.read(people[i]!);
    s.wakes.arise(offer(`more-${++more}`), `${people[i]!.agent}:${people[i]!.sessionId}`, runs[i]!.id);
    return "ABCD"[i]!;
  };
  const take = async (slots: number) => {
    let out = "";
    for (let i = 0; i < slots; i++) out += await slot();
    return out;
  };
  /** The order as the coordinator's act writes it: the first at revision 1 from the journal's position, an edit one revision on. */
  const order = (letters: string) => {
    const workstreams = JSON.stringify([...letters].map((l) => runs["ABCD".indexOf(l)]!.scope));
    // The same order again is no edit: the coordinator's act is refused as unchanged, and storage refuses it too.
    if (s.db.prepare("SELECT 1 FROM team_priorities WHERE project = ? AND workstreams = ?").get(s.ids.P1, workstreams)) return;
    if (s.db.prepare("SELECT 1 FROM team_priorities WHERE project = ?").get(s.ids.P1))
      s.db.prepare("UPDATE team_priorities SET workstreams = ?, revision = revision + 1, at = ? WHERE project = ?").run(workstreams, s.time.now, s.ids.P1);
    else
      s.db
        .prepare(
          "INSERT INTO team_priorities(project, revision, workstreams, rotation_from, at) VALUES (?, 1, ?, (SELECT coalesce(max(rowid), 0) FROM agent_messages), ?)",
        )
        .run(s.ids.P1, workstreams, s.time.now);
  };
  const rotation = () => Number(s.db.prepare("SELECT rotation_from FROM team_priorities WHERE project = ?").get(s.ids.P1)?.rotation_from);
  return { s, runs, slot, take, order, rotation };
}

test("with no order, three waiting workstreams take the one slot in turn as they always did", async () => {
  const r = rotating();
  assert.equal(await r.take(9), "ABCABCABC");
  assert.equal(r.s.count("SELECT count(*) AS n FROM team_priorities"), 0);
});

test("an order decides who goes first in a rotation, and every waiting workstream still gets its slot in each", async () => {
  const r = rotating();
  r.order("CBA");
  assert.equal(await r.take(9), "CBACBACBA");
});

test("an order changed at a rotation's end can give one workstream two slots in a row, and never two in one rotation", async () => {
  const r = rotating();
  r.order("ABC");
  assert.equal(await r.take(3), "ABC");
  r.order("CBA");
  assert.equal(await r.take(6), "CBACBA");
});

test("an order changed in the middle of a rotation only reorders the workstreams that weren't served in it", async () => {
  const r = rotating();
  r.order("CBA");
  assert.equal(await r.slot(), "C");
  const began = r.rotation();
  r.order("ABC");
  assert.equal(r.rotation(), began, "an edit begins no rotation");
  assert.equal(await r.take(2), "AB");
  assert.equal(await r.take(3), "ABC");
  assert.ok(r.rotation() > began);
});

test("editing the order after every admission to favor the workstream just served gives it nothing extra", async () => {
  const r = rotating();
  r.order("ABC");
  let served = "";
  for (let i = 0; i < 12; i++) {
    const got = await r.slot();
    served += got;
    // The coordinator puts the run that was just served first again, every time.
    r.order(got + "ABC".replace(got, ""));
  }
  for (let rotation = 0; rotation < 4; rotation++) assert.equal([...served.slice(rotation * 3, rotation * 3 + 3)].sort().join(""), "ABC", served);
  assert.ok(r.s.count("SELECT revision AS n FROM team_priorities") > 8, "the order really was edited, again and again");
  // Storage refuses an edit that would move the rotation, and one that claims to be an edit and changes nothing.
  assert.throws(() => r.s.db.prepare("UPDATE team_priorities SET revision = revision + 1").run(), /never moves its rotation/);
});

test("two edits with no admission between them begin no rotation, and the last one orders what is left", async () => {
  const r = rotating();
  r.order("ABC");
  assert.equal(await r.slot(), "A");
  const began = r.rotation();
  r.order("ACB");
  r.order("ABC");
  r.order("ACB");
  assert.equal(r.rotation(), began);
  assert.equal(await r.take(2), "CB");
  assert.equal(await r.take(3), "ACB");
});

test("a first choice that is held keeps its place while the others go on in turn, and is served when the hold ends", async () => {
  const r = rotating();
  r.order("ABC");
  r.s.runs.pause(r.runs[0]!.id);
  const began = r.rotation();
  assert.equal(await r.take(6), "BCBCBC", "being served never refuses a run that could be admitted");
  assert.equal(r.rotation(), began, "the rotation waits for the held run");
  assert.equal(r.s.used(r.runs[0]!.id), 0);
  r.s.runs.resume(r.runs[0]!.id);
  assert.equal(await r.slot(), "A");
  assert.equal(await r.take(3), "ABC");
});

test("an order exchanges places only among the workstreams it names, and every workstream keeps its one slot in each round", async () => {
  const plain = rotating(4);
  assert.equal(await plain.take(8), "ABCDABCD");
  // C takes A's place, the first. A, still the run admitted longest ago, is next as it would have been. B and D, which
  // the order doesn't name, are never passed by a run that was served, and get their slot in every round of four.
  const r = rotating(4);
  r.order("CA");
  assert.equal(await r.take(8), "CABDCABD");
});

test("an order narrowed to one workstream and widened again ends no rotation early: each workstream still gets one slot in three", async () => {
  // Checkpoint 2, finding 6: only the runs the order named decided when a rotation ended, so naming A alone ended it
  // as soon as A was served, and A was served again before B and C had their slot (ABCABACABACA, 6 to 3 to 3).
  const r = rotating();
  let served = "";
  for (let i = 0; i < 12; i++) {
    r.order(i % 4 === 0 ? "A" : "ABC");
    served += await r.slot();
  }
  assert.equal(served, "ABCABCABCABC");
  assert.ok(r.s.count("SELECT revision AS n FROM team_priorities") >= 6, "the order really was edited");
  // An order that names one workstream while another, unnamed one still waits unserved begins no rotation.
  const one = rotating();
  one.order("A");
  assert.equal(await one.slot(), "A");
  const began = one.rotation();
  assert.equal(await one.take(2), "BC");
  assert.equal(one.rotation(), began, "B and C waited unserved, so A being served ended nothing");
  assert.equal(await one.take(3), "ABC");
  assert.ok(one.rotation() > began);
});
