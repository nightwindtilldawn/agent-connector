// Team, milestone 2 (docs/adr/0007-team-coordination-loop.md, "Runs, the turn limit and pausing"; docs/team.md):
// runs, the turn limit, the pause of one run and Pause all. These tests hold that a turn is reserved in the
// transaction that allows a delivery and given back only on a definite refusal, that both pauses survive a restart,
// that the owner's own messages are never counted or held, and that with no run and nothing paused every delivery is
// decided exactly as it was before.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { after, test } from "node:test";
import { codexEnqueue, EXCLUSIVE_OPEN } from "../src/agents/codex-send.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { type Db, openDb } from "../src/db.ts";
import { Billing, type BillingProof } from "../src/billing.ts";
import type { Meter } from "../src/billing-meter.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { channelDelivery } from "../src/messaging/channel-delivery.ts";
import { codexDelivery } from "../src/messaging/integrations/codex.ts";
import { type AgentIntegration, type Delivery, type Eligibility, Integrations, type Observation } from "../src/messaging/integration.ts";
import { exchangeBudget, sessionRate } from "../src/messaging/limiters.ts";
import { type MessageEvent, Messenger } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY, type MessagingPolicy } from "../src/messaging/policy.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { claims } from "../src/messaging/git-project.ts";
import { Projects } from "../src/messaging/projects.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import {
  agentsLeftBehind,
  approvedRunTaskOf,
  freeMemoryMb,
  leadingRefusal,
  rememberDesktopOnly,
  runTaskOf,
  sessionInLedger,
  TEAM_REFUSALS,
  TeamRuns,
  TURN_LIMIT_MAX,
  wakeHold,
  STAND_INS_KEPT,
  withoutSessionsOf,
} from "../src/team-runs.ts";
import { DESKTOP_ONLY_SESSION } from "../src/api-types.ts";
import { WorkClaims } from "../src/working-claims.ts";
import { ClaimError } from "../src/working-errors.ts";
import { type TaskInput, WorkingState } from "../src/working-state.ts";
import { threadMessage } from "../web/src/team-thread.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";
import { deliveryDraining } from "../src/team-delivery-schema.ts";
import { checkouts } from "../src/workstream-checkouts.ts";
import { directoryId } from "../src/messaging/project-consent.ts";
import { checkoutHeld, settleStarted } from "../src/team-execution.ts";
import { deliveryRun } from "./team/delivery-scope.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-runs-"));
/** Releases of files a test still holds (locked, below): a failing test must not keep the folder from being removed. */
const holding = new Set<() => void>();
after(() => {
  for (const release of holding) release();
  rmSync(root, { recursive: true, force: true });
});
const folder = (name: string) => {
  const p = join(root, name);
  mkdirSync(p, { recursive: true });
  return p;
};
const P1 = folder("project-one");
const P2 = folder("project-two");
const RUNS = MIGRATIONS.find((m) => m.description.startsWith("Team: runs"))!;

/** Each setup presents its own idempotency keys, so a ledger opened twice never mistakes a new request for an old one. */
let setups = 0;

/** A gate a test opens when it's ready. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

/**
 * A test-only agent: sessions from a table (id → folder), and a Delivery that records each handoff and answers as
 * its script says. `during` runs inside the handoff, after the engine's last look.
 */
function fakeAgent(id: string, sessions: Record<string, string>) {
  const dispatched: Array<{ session: string; id: string }> = [];
  const evidence = new Map<string, Observation>();
  const state = {
    next: "queued" as "queued" | "refused" | "uncertain" | "throw",
    turn: {} as Record<string, boolean>,
    gate: null as Promise<void> | null,
    during: null as (() => void) | null,
    /** The client's own preparation before its handoff: it waits for this, then asks the engine's last look. */
    preparing: null as Promise<void> | null,
    /** What it waited for was a look at the session's folder: it says so, as the billing gate does. */
    looked: false,
  };
  const delivery: Delivery = {
    availability: () => ({ ok: true, needsWake: false }),
    async dispatch(session, message, opts) {
      if (state.preparing) {
        await state.preparing;
        const stopped = opts.lastLook?.(state.looked);
        if (stopped) return { state: "refused", reason: stopped };
      }
      state.during?.();
      if (state.next === "throw") throw new Error("crashed");
      if (state.next === "refused") return { state: "refused", reason: "no" };
      dispatched.push({ session, id: message.id });
      return state.next === "queued" ? { state: "queued", receipt: message.id } : { state: "uncertain", reason: "maybe" };
    },
    observe: (_s, m) => evidence.get(m.id) ?? (m.receipt ? "pending" : "unknown"),
    turnActive: async (session) => state.turn[session] ?? false,
  };
  const info = (sessionId: string) => ({ agent: id, sessionId, title: `${id} ${sessionId}`, workspace: sessions[sessionId] ?? null });
  const integration: AgentIntegration = {
    id,
    tools: ["whoami", "list_sessions", "send_message", "get_replies"],
    sessions: {
      async eligibility(sessionId): Promise<Eligibility> {
        if (state.gate) await state.gate;
        return sessionId in sessions ? { ok: true, session: info(sessionId) } : { ok: false, reason: "No such session." };
      },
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
const A3 = who("alpha", "a3", P2);
const B2 = who("beta", "b2", P1);
const toA1 = { agent: "alpha", sessionId: "a1" };
const toB1 = { agent: "beta", sessionId: "b1" };
const toB2 = { agent: "beta", sessionId: "b2" };

/**
 * alpha (a1, a2 in project one; a3 in project two) and beta (b2 in project one; b1 in project two), messaging on.
 * `team: false` builds the messenger as it was before Team: with messaging's own limiters only.
 */
function setup(
  opts: {
    db?: Db;
    team?: boolean;
    policy?: Partial<MessagingPolicy>;
    /** Folder lookups fail while this says so (a drive that went away for a moment). */
    lookupsFail?: () => boolean;
    /** Registers the agents behind billing enforcement, and beta proves each delivery with this. */
    betaProof?: () => BillingProof | Promise<BillingProof>;
    /** With betaProof: the meter beta's paid deliveries are followed by. */
    betaMeter?: Meter;
    betaReplies?: AgentIntegration["replies"];
  } = {},
) {
  const db = opts.db ?? openDb(":memory:");
  const projects = new Projects(db, {
    realpath: (p) => {
      if (opts.lookupsFail?.()) throw new Error("The device is not ready.");
      return realpathSync.native(p);
    },
  });
  projects.register(P1);
  projects.register(P2);
  const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
  const ids = { P1: projectOf(P1)!, P2: projectOf(P2)! };
  assert.ok(ids.P1 && ids.P2 && ids.P1 !== ids.P2);
  const access = new AgentAccess(db);
  const alpha = fakeAgent("alpha", { a1: P1, a2: P1, a3: P2 });
  const beta = fakeAgent("beta", { b1: P2, b2: P1 });
  if (opts.betaReplies) beta.integration.replies = opts.betaReplies;
  if (opts.betaProof) beta.integration.billing = { verify: opts.betaProof, ...(opts.betaMeter ? { meter: opts.betaMeter } : {}) };
  const billing = new Billing(db);
  const integrations = (opts.betaProof ? new Integrations({ billing }) : new Integrations()).register(alpha.integration).register(beta.integration);
  const ws = new WorkingState(db);
  let now = 1_700_000_000_000;
  const runs: TeamRuns = new TeamRuns(db, {
    integrations,
    settings: (project) => claims.settings(project),
    replyPending: (ref) => claims.replyPending(ref),
    clock: () => ++now,
  });
  const claims: WorkClaims = new WorkClaims(db, ws, {
    access,
    projectOf,
    projectNow: (workspace) => projects.onlyProject(workspace),
    sessionNow: async (p) => {
      const listed = await integrations.get(p.agent)?.sessions?.eligibility(p.sessionId);
      return listed && "ok" in listed && listed.ok ? { workspace: listed.session.workspace } : null;
    },
    team: runs,
    ...(opts.betaReplies && {
      teamWork: { reply: (agent: string, session: string, id: string) => integrations.get(agent)?.replies?.status(session, id)?.state },
    }),
    clock: () => ++now,
  });
  if (opts.betaReplies) integrations.replying = (agent, session) => claims.replying(agent + ":" + session);
  const policy: MessagingPolicy = { ...DEFAULT_POLICY, enabled: true, firstContactApproval: false, sendsPerMinute: 30, ...opts.policy };
  const messenger = new Messenger(db, integrations, {
    projects,
    access,
    policy: () => policy,
    ...(opts.team === false ? {} : { limiters: (ledger, exchanges) => [exchangeBudget(exchanges), sessionRate(ledger), runs.limiter] }),
  });
  const events: MessageEvent[] = [];
  messenger.on("message", (e) => events.push(e));
  let n = 0;
  const keys = `s${++setups}-`;
  const send = (
    from: AgentSessionPrincipal,
    to: { agent: string; sessionId: string } | null,
    text: string,
    more: { replyTo?: string; replyDelivery?: "pull" } = {},
  ) =>
    messenger.send({
      from,
      presenter: `${from.agent}:${from.sessionId}`,
      idempotencyKey: `${keys}k${++n}`,
      to,
      text,
      replyTo: more.replyTo,
      replyDelivery: more.replyDelivery,
    });
  const owner = (to: { agent: string; sessionId: string }, text: string) =>
    messenger.send({ from: { kind: "user" }, presenter: "user", idempotencyKey: `${keys}u${++n}`, to, text });
  /** Team on in project one, a1 its leader, and a run with this turn limit. */
  const started = async (turnLimit = 30) => {
    claims.setSettings(ids.P1, { mode: "ask", team: "ask" });
    const leader = (await claims.designate(ids.P1, "alpha:a1", "leader-2")).designation;
    return { leader, run: runs.start(ids.P1, { goal: "Ship the importer.", leader, turnLimit }) };
  };
  /** Each reserved turn's state, by the id of the message it was reserved for. */
  const turns = () =>
    Object.fromEntries(
      (db.prepare("SELECT message, state FROM team_turns").all() as Array<{ message: string; state: string }>).map((t) => [t.message, t.state]),
    ) as Record<string, string>;
  const count = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  /** The recipient's runtime records the message, as a reply to it needs. */
  const seen = (agent: ReturnType<typeof fakeAgent>, id: string) => {
    agent.evidence.set(id, "observed");
    messenger.follow();
    assert.equal(messenger.journal.get(id)!.state, "observed");
  };
  const lastKey = () => `${keys}k${n}`;
  return {
    db,
    ids,
    projects,
    access,
    alpha,
    beta,
    integrations,
    billing,
    ws,
    claims,
    runs,
    messenger,
    events,
    send,
    owner,
    started,
    turns,
    count,
    seen,
    lastKey,
    policy,
  };
}

/** The owner's edit of a task: its stored fields, changed. */
function edit(ws: WorkingState, id: string, change: Partial<TaskInput>) {
  const t = ws.task(id)!;
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = t;
  return ws.update({ ...input, ...change }, revision);
}

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ClaimError) return error.code;
    throw error;
  }
  return null;
};

// ---- runs ----

test("the owner starts a run only where Team and agent claims are on, under a live leader designation, one per project", async () => {
  const s = setup();
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "g", leader: "none" })),
    "project-off",
  );
  s.claims.setSettings(s.ids.P1, { mode: "ask" });
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "g", leader: "none" })),
    "team-off",
  );
  s.claims.setSettings(s.ids.P1, { team: "ask" });
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "g", leader: "none" })),
    "run-leader",
  );
  const leader = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
  // A reviewer's designation leads nothing, and a leader of another project doesn't lead this one.
  const reviewer = (await s.claims.designate(s.ids.P1, "beta:b2", "reviewer")).designation;
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "g", leader: reviewer })),
    "run-leader",
  );
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const elsewhere = (await s.claims.designate(s.ids.P2, "alpha:a3", "leader-2")).designation;
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "g", leader: elsewhere })),
    "run-leader",
  );
  for (const bad of [
    { goal: "", leader },
    { goal: "x".repeat(2001), leader },
    { goal: "g", leader, turnLimit: 0 },
    { goal: "g", leader, turnLimit: 1.5 },
  ])
    assert.equal(
      code(() => s.runs.start(s.ids.P1, bad)),
      "invalid",
    );
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "g", leader, turnLimit: TURN_LIMIT_MAX + 1 })),
    "invalid",
  );
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_runs"), 0);

  const run = s.runs.start(s.ids.P1, { goal: "  Ship the importer.  ", leader });
  assert.deepEqual(
    { ...run, id: "", startedAt: 0 },
    {
      id: "",
      project: s.ids.P1,
      leader,
      leaderSession: "alpha:a1",
      goal: "Ship the importer.",
      state: "running",
      reason: null,
      turnLimit: 30,
      turnsUsed: 0,
      startedAt: 0,
      pausedAt: null,
      endedAt: null,
    },
  );
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "another", leader })),
    "run-open",
  );
  assert.deepEqual(s.runs.openRun(s.ids.P1), run);
  assert.equal(s.runs.openRun(s.ids.P2), null);
  // Another project's run is its own.
  const other = s.runs.start(s.ids.P2, { goal: "g", leader: elsewhere, turnLimit: 5 });
  assert.equal(other.turnLimit, 5);
  // Stopped is final, and then the project can have a new run.
  const stopped = s.runs.stop(run.id);
  assert.deepEqual([stopped.state, stopped.reason, stopped.endedAt !== null], ["ended", "stopped", true]);
  assert.deepEqual(s.runs.stop(run.id), stopped);
  for (const act of [() => s.runs.pause(run.id), () => s.runs.resume(run.id), () => s.runs.setLimit(run.id, 40), () => s.runs.setLeader(run.id, leader)])
    assert.equal(code(act), "run-ended");
  assert.equal(
    code(() => s.runs.pause("nope")),
    "unknown",
  );
  assert.equal(s.runs.start(s.ids.P1, { goal: "again", leader }).state, "running");
  assert.deepEqual(
    s.runs.events(run.id).map((e) => [e.action, e.actor]),
    [
      ["start", "owner"],
      ["end", "owner"],
    ],
  );
});

test("storage holds a run's rules whatever writes: one open run, an ended run stays ended, a turn only for a running run under its limit", async () => {
  const s = setup();
  const { run, leader } = await s.started(2);
  const insert = (id: string, project: string, lead: string | null, state = "running") =>
    s.db
      .prepare("INSERT INTO team_runs(id, project, leader, goal, state, turn_limit, turns_used, started_at) VALUES (?, ?, ?, 'g', ?, 5, 0, 1)")
      .run(id, project, lead, state);
  assert.throws(() => insert("r2", s.ids.P1, leader), /UNIQUE/);
  // Team off in project two, with a live leader there: storage refuses the run for the setting alone.
  // A Team leader is designated only where Team is on, and stays the project's leader when Team is turned off.
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const there = (await s.claims.designate(s.ids.P2, "alpha:a3", "leader-2")).designation;
  s.claims.setSettings(s.ids.P2, { team: "off" });
  assert.throws(() => insert("r3", s.ids.P2, there), /Team and agent claims are on/);
  s.claims.setSettings(s.ids.P2, { team: "ask" });
  assert.throws(() => insert("r3", s.ids.P2, leader), /live designation of its own project/);
  assert.throws(() => insert("r3", s.ids.P2, null), /live designation of its own project/);
  assert.throws(() => s.db.prepare("UPDATE team_runs SET leader = 'someone' WHERE id = ?").run(run.id), /live designation of its own project and scope/);
  assert.throws(() => s.db.prepare("UPDATE team_runs SET goal = 'other' WHERE id = ?").run(run.id), /identity never changes/);
  assert.throws(() => s.db.prepare("DELETE FROM team_runs WHERE id = ?").run(run.id), /A run is kept/);

  const turn = (message: string, state = "reserved") =>
    s.db.prepare("INSERT INTO team_turns(message, run, state, reserved_at) VALUES (?, ?, ?, 1)").run(message, run.id, state);
  assert.throws(() => turn("m0", "used"), /reserved when it is recorded/);
  turn("m1");
  turn("m2");
  assert.equal(s.runs.run(run.id)?.turnsUsed, 2);
  // Past the limit the count's own check refuses the turn.
  assert.throws(() => turn("m3"), /CHECK constraint failed/);
  assert.throws(() => turn("m1"), /UNIQUE|PRIMARY/);
  // Given back once: from reserved, or from used (the client definitely refused it after taking it). Given back
  // stays so, a used turn becomes nothing else, and an uncertain one is never given back.
  s.db.prepare("UPDATE team_turns SET state = 'returned', settled_at = 2 WHERE message = 'm1'").run();
  assert.equal(s.runs.run(run.id)?.turnsUsed, 1);
  assert.throws(() => s.db.prepare("UPDATE team_turns SET state = 'used' WHERE message = 'm1'").run(), /stays so/);
  s.db.prepare("UPDATE team_turns SET state = 'used', settled_at = 2 WHERE message = 'm2'").run();
  assert.throws(() => s.db.prepare("UPDATE team_turns SET state = 'uncertain' WHERE message = 'm2'").run(), /stays so/);
  assert.throws(() => s.db.prepare("UPDATE team_turns SET state = 'reserved', settled_at = NULL WHERE message = 'm2'").run(), /stays so/);
  turn("m2b");
  s.db.prepare("UPDATE team_turns SET state = 'used', settled_at = 2 WHERE message = 'm2b'").run();
  assert.equal(s.runs.run(run.id)?.turnsUsed, 2);
  s.db.prepare("UPDATE team_turns SET state = 'returned', settled_at = 3 WHERE message = 'm2b'").run();
  assert.equal(s.runs.run(run.id)?.turnsUsed, 1, "given back once");
  assert.throws(() => s.db.prepare("UPDATE team_turns SET state = 'used' WHERE message = 'm2b'").run(), /stays so/);
  turn("m2c");
  s.db.prepare("UPDATE team_turns SET state = 'uncertain', settled_at = 2 WHERE message = 'm2c'").run();
  assert.throws(() => s.db.prepare("UPDATE team_turns SET state = 'returned' WHERE message = 'm2c'").run(), /stays so/);
  s.db.prepare("UPDATE team_turns SET state = 'used' WHERE message = 'm2c'").run();
  assert.throws(() => s.db.prepare("DELETE FROM team_turns").run(), /kept/);
  assert.equal(s.runs.run(run.id)?.turnsUsed, 2);
  s.runs.setLimit(run.id, 3);
  // No turn for a paused run, or while everything is paused.
  s.runs.pause(run.id);
  assert.throws(() => turn("m4"), /only for a running run/);
  s.runs.resume(run.id);
  s.runs.pauseAll();
  assert.throws(() => turn("m4"), /only for a running run/);
  s.runs.resumeAll();
  turn("m4");
  // Ended is final in storage too; a turn reserved before the end can still be given back.
  s.runs.stop(run.id);
  assert.throws(() => s.db.prepare("UPDATE team_runs SET state = 'running', reason = NULL, ended_at = NULL WHERE id = ?").run(run.id), /stays ended/);
  assert.throws(() => s.db.prepare("UPDATE team_runs SET turn_limit = 9 WHERE id = ?").run(run.id), /stays ended/);
  assert.throws(() => turn("m5"), /only for a running run/);
  s.db.prepare("UPDATE team_turns SET state = 'returned', settled_at = 3 WHERE message = 'm4'").run();
  assert.equal(s.runs.run(run.id)?.turnsUsed, 2);
  assert.throws(() => s.db.prepare("UPDATE team_run_events SET action = 'x'").run(), /only added to/);
  assert.throws(() => s.db.prepare("DELETE FROM team_run_events").run(), /kept/);
  assert.throws(() => s.db.prepare("DELETE FROM team_pause").run(), /kept/);
});

test("a single run started after the settings preview needs a new confirmation before either switch can end it", async () => {
  const s = setup();
  const { run } = await s.started();
  const project = s.ids.P1;
  const { mode, team } = s.claims.settings(project);
  const shown = { mode, team, claims: [] };
  for (const expectedRuns of [undefined, [], ["old"]])
    for (const change of [{ mode: "off" }, { team: "off" }]) {
      assert.throws(() => s.claims.setSettings(project, { ...change, expectedRuns, shown }), { code: "stale" });
      assert.equal(s.runs.run(run.id)?.state, "running");
    }
  s.claims.setSettings(project, { team: "off", expectedRuns: [run.id], shown });
  assert.equal(s.runs.run(run.id)?.state, "ended");
});

test("a run ends in the settings decision that turns Team or agent claims off, and storage ends it however the setting is written", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  s.runs.pause(run.id);
  const off = s.claims.setSettings(s.ids.P1, { team: "off" });
  const ended = s.runs.run(run.id)!;
  assert.deepEqual([ended.state, ended.reason, ended.pausedAt], ["ended", "team-off", null]);
  assert.equal((s.db.prepare("SELECT decision FROM team_runs WHERE id = ?").get(run.id) as { decision: string }).decision, off.decision);
  assert.deepEqual(s.runs.events(run.id).at(-1), {
    run: run.id,
    action: "end",
    actor: "owner",
    detail: { reason: "team-off", decision: off.decision },
    at: ended.endedAt,
  });
  // A setting that stays off, or changes something else, ends nothing more and starts nothing.
  s.claims.setSettings(s.ids.P1, { reviewTrust: "routing" });
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_run_events WHERE action = 'end'"), 1);

  // Agent claims Off: the designation ends too, in the same decision.
  s.claims.setSettings(s.ids.P1, { team: "ask" });
  const second = s.runs.start(s.ids.P1, { goal: "g", leader });
  const projectOff = s.claims.setSettings(s.ids.P1, { mode: "off" });
  assert.deepEqual([s.runs.run(second.id)!.state, s.runs.run(second.id)!.reason], ["ended", "project-off"]);
  assert.equal((s.db.prepare("SELECT decision FROM team_runs WHERE id = ?").get(second.id) as { decision: string }).decision, projectOff.decision);
  // Team stayed on in the settings, and nothing runs: a new run needs claims on and a new leader.
  assert.equal(s.claims.settings(s.ids.P1).team, "ask");
  assert.equal(
    code(() => s.runs.start(s.ids.P1, { goal: "g", leader })),
    "project-off",
  );

  // Storage ends the run in the statement that records the decision, whatever wrote it.
  s.claims.setSettings(s.ids.P1, { mode: "ask" });
  const again = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
  const third = s.runs.start(s.ids.P1, { goal: "g", leader: again });
  const record = (id: string, project: string, mode: string, changes: unknown) =>
    s.db
      .prepare("INSERT INTO work_policy_decisions(id, project, old_mode, new_mode, changes, at) VALUES (?, ?, 'ask', ?, ?, 77)")
      .run(id, project, mode, JSON.stringify(changes));
  // A decision that turns Team on, changes another setting, or is about another project ends nothing.
  record("d-on", s.ids.P1, "ask", { team: ["off", "ask"] });
  record("d-other", s.ids.P1, "allow", { mode: ["ask", "allow"] });
  record("d-elsewhere", s.ids.P2, "off", { team: ["ask", "off"] });
  assert.equal(s.runs.run(third.id)!.state, "running");
  record("d-off", s.ids.P1, "ask", { team: ["ask", "off"] });
  const byStorage = s.runs.run(third.id)!;
  assert.deepEqual([byStorage.state, byStorage.reason, byStorage.endedAt], ["ended", "team-off", 77]);
  assert.deepEqual(s.runs.events(third.id).at(-1), { run: third.id, action: "end", actor: "owner", detail: { reason: "team-off", decision: "d-off" }, at: 77 });
});

test("a run follows the owner's replacement of its leader, has no leader when the designation ends another way, and takes one the owner names", async () => {
  const s = setup();
  const { run, leader } = await s.started();
  // Replaced: the new designation leads the run, in the same decision.
  const replaced = await s.claims.designate(s.ids.P1, "alpha:a2", "leader-2");
  assert.deepEqual(replaced.replaced, [leader]);
  let now = s.runs.run(run.id)!;
  assert.deepEqual([now.leader, now.leaderSession, now.state], [replaced.designation, "alpha:a2", "running"]);
  assert.deepEqual(s.runs.events(run.id).at(-1)?.detail, { from: leader, to: replaced.designation, replaced: true });
  // Removed: no leader, and the run goes on.
  s.claims.removeDesignation(replaced.designation);
  now = s.runs.run(run.id)!;
  assert.deepEqual([now.leader, now.leaderSession, now.state], [null, null, "running"]);
  // A designation made afterwards doesn't take the run by itself: the owner names it.
  const next = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
  assert.equal(s.runs.run(run.id)!.leader, null);
  assert.equal(
    code(() => s.runs.setLeader(run.id, replaced.designation)),
    "run-leader",
  );
  const reviewer = (await s.claims.designate(s.ids.P1, "beta:b2", "reviewer")).designation;
  assert.equal(
    code(() => s.runs.setLeader(run.id, reviewer)),
    "run-leader",
  );
  now = s.runs.setLeader(run.id, next);
  assert.deepEqual([now.leader, now.leaderSession], [next, "alpha:a1"]);
  // Revoked access ends the designation in storage, and the run's leader with it.
  s.access.revoke({ kind: "session", agent: "alpha", sessionId: "a1" });
  assert.equal(s.runs.run(run.id)!.leader, null);
  // An ended run keeps the designation that last led it, as history.
  const { db } = s;
  s.access.restore({ kind: "session", agent: "alpha", sessionId: "a1" });
  const last = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
  s.runs.setLeader(run.id, last);
  s.runs.stop(run.id);
  s.claims.removeDesignation(last);
  assert.equal((db.prepare("SELECT leader FROM team_runs WHERE id = ?").get(run.id) as { leader: string }).leader, last);
  assert.equal(s.runs.run(run.id)!.leaderSession, null);
});

test("a designation this engine can't read as a grant leads no run: another schema, or actions that aren't a list of words", async () => {
  // As a later version might record one, and as a damaged ledger might hold one.
  const planted = (s: ReturnType<typeof setup>, id: string, schema: string, actions: string, exclusive = 0) => {
    s.db.prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES (?, ?, ?, ?, ?)").run(id, schema, id, actions, exclusive);
    s.db
      .prepare(
        `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
         VALUES (?, ?, 'alpha:a1', 'alpha', ?, ?, ?, ?, ?, 'live', 1)`,
      )
      .run(`d-${id}`, s.ids.P1, id, id, schema, actions, exclusive);
    return `d-${id}`;
  };
  const later = setup();
  later.claims.setSettings(later.ids.P1, { mode: "ask", team: "ask" });
  // The leader's own action, which one designation holds at a time.
  const only = planted(later, "future", "role/9", '["offer"]', 1);
  assert.equal(
    code(() => later.runs.start(later.ids.P1, { goal: "g", leader: only })),
    "run-leader",
  );

  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  // Its Team leader is appointed first: appointing one ends every other designation that grants the same.
  const { run, leader } = await s.started();
  s.db.exec("DROP TRIGGER work_roles_actions; DROP TRIGGER work_roles_agree; DROP TRIGGER work_designations_one_holder");
  const unreadable = [
    planted(s, "future", "role/9", '["propose"]'),
    planted(s, "mixed", "role/1", '["propose",7]'),
    planted(s, "blank", "role/1", '["propose",""]'),
  ];
  // The same, readable: it leads.
  const readable = planted(s, "planner", "role/1", '["propose"]');
  for (const id of unreadable)
    assert.equal(
      code(() => s.runs.start(s.ids.P1, { goal: "g", leader: id })),
      "run-leader",
      id,
    );
  for (const id of unreadable) {
    assert.equal(
      code(() => s.runs.setLeader(run.id, id)),
      "run-leader",
      id,
    );
    // The owner's replacement of the leader hands the run to nothing it can't read.
    const handOver = s.runs.replacing([leader]);
    s.db.prepare("UPDATE team_runs SET leader = NULL WHERE id = ?").run(run.id);
    handOver(id, 2);
    assert.equal(s.runs.run(run.id)!.leader, null, id);
    // Storage knows only that it is live. A run recorded under one shows no session as its leader.
    s.db.prepare("UPDATE team_runs SET leader = ? WHERE id = ?").run(id, run.id);
    assert.equal(s.runs.run(run.id)!.leaderSession, null, id);
    assert.deepEqual([s.runs.openRun(s.ids.P1)!.leaderSession, s.runs.list(s.ids.P1)[0]!.leaderSession], [null, null], id);
    s.runs.setLeader(run.id, leader);
    assert.equal(s.runs.run(run.id)!.leaderSession, "alpha:a1");
  }
  assert.equal(s.runs.setLeader(run.id, readable).leaderSession, "alpha:a1");
});

// ---- the turn limit ----

test("a turn is reserved for each delivery an agent starts to a session in the run's project, and for no other", async () => {
  const s = setup();
  const { run } = await s.started(3);
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const one = await s.send(A2, toB2, "to the run's project");
  assert.equal(one.state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  assert.deepEqual(s.turns(), { [one.id!]: "used" });
  const firstKey = s.lastKey();
  // A project with Team on and no run, reached by a session of the run's own agent: not counted.
  assert.equal((await s.send(A3, toB1, "to project two")).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  // The same request presented again changes nothing.
  const again = await s.messenger.send({ from: A2, presenter: "alpha:a2", idempotencyKey: firstKey, to: toB2, text: "to the run's project" });
  assert.equal(again.id, one.id);
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  // A denied request reserves nothing.
  assert.equal((await s.send(A2, { agent: "beta", sessionId: "nobody" }, "x")).state, "denied");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), 1);
});

test("two deliveries racing for the last turn: exactly one is allowed", async () => {
  const s = setup();
  const { run } = await s.started(2);
  const first = await s.send(A2, toB2, "first");
  assert.equal(first.state, "queued");
  // Both requests pass every check that waits before either reaches its transaction.
  const g = gate();
  s.beta.state.gate = g.promise;
  const racing = [s.send(A1, toB2, "one of two"), s.send(A2, toB2, "two of two")];
  await new Promise((r) => setImmediate(r));
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  g.open();
  s.beta.state.gate = null;
  const results = await Promise.all(racing);
  assert.deepEqual(results.map((r) => r.state).sort(), ["denied", "queued"]);
  assert.equal(results.find((r) => r.state === "denied")!.reason, TEAM_REFUSALS.turnLimit);
  const after = s.runs.run(run.id)!;
  assert.deepEqual([after.turnsUsed, after.turnLimit, after.state], [2, 2, "running"]);
  assert.equal(s.beta.dispatched.length, 2);
  // The refused request reserved nothing: only the two that were sent have a turn, each its own.
  assert.deepEqual(s.turns(), { [first.id!]: "used", [results.find((r) => r.state === "queued")!.id!]: "used" });
  // At the limit the run doesn't end. The refusal is journaled without the text; raising the limit lets the next through.
  const denied = s.messenger.journal.get(results.find((r) => r.state === "denied")!.id!)!;
  assert.deepEqual([denied.state, denied.text], ["denied", null]);
  assert.equal(
    code(() => s.runs.setLimit(run.id, 1)),
    "invalid",
  );
  assert.equal(s.runs.setLimit(run.id, 3).turnLimit, 3);
  assert.equal((await s.send(A1, toB2, "after the raise")).state, "queued");
  assert.equal((await s.send(A1, toB2, "past it again")).reason, TEAM_REFUSALS.turnLimit);
  assert.equal(s.runs.run(run.id)!.turnsUsed, 3);
});

test("a turn is given back only when the delivery was definitely refused, once; an uncertain delivery keeps it", async () => {
  const s = setup();
  const { run } = await s.started(5);
  s.beta.state.next = "refused";
  const refused = await s.send(A2, toB2, "the client says no");
  assert.equal(refused.state, "failed");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 0);
  assert.deepEqual(s.turns(), { [refused.id!]: "returned" });
  // Told again, by the limiter's own interface or by housekeeping: nothing changes.
  s.runs.limiter.settled!(refused.id!, "refused", 5);
  s.runs.limiter.settled!(refused.id!, "queued", 6);
  assert.equal(s.runs.reconcile(), 0);
  assert.equal(s.runs.run(run.id)!.turnsUsed, 0);
  assert.deepEqual(s.turns(), { [refused.id!]: "returned" });

  s.beta.state.next = "uncertain";
  const uncertain = await s.send(A2, toB2, "may have arrived");
  assert.equal(uncertain.state, "uncertain");
  s.beta.state.next = "throw";
  const crashed = await s.send(A2, toB2, "the handoff threw");
  assert.equal(crashed.state, "uncertain");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 2);
  s.runs.limiter.settled!(uncertain.id!, "refused", 7);
  assert.equal(s.runs.run(run.id)!.turnsUsed, 2);
  assert.deepEqual(s.turns(), { [refused.id!]: "returned", [uncertain.id!]: "uncertain", [crashed.id!]: "uncertain" });
  // Evidence that it arrived after all: still one turn, now known used.
  s.beta.evidence.set(uncertain.id!, "observed");
  s.messenger.follow();
  assert.equal(s.runs.reconcile(), 1);
  assert.deepEqual(s.turns(), { [refused.id!]: "returned", [uncertain.id!]: "used", [crashed.id!]: "uncertain" });
  assert.equal(s.runs.run(run.id)!.turnsUsed, 2);

  // A recipient whose agent can't receive at all: refused before any handoff, and given back.
  const mute = fakeAgent("mute", { m1: P1 });
  delete mute.integration.delivery;
  s.integrations.register(mute.integration);
  s.beta.state.next = "queued";
  const before = s.runs.run(run.id)!.turnsUsed;
  await s.send(A2, { agent: "mute", sessionId: "m1" }, "nobody can take this");
  assert.equal(s.runs.run(run.id)!.turnsUsed, before);
});

test("an engine that stopped after reserving and before the handoff was recorded keeps the turn used, and never sends again", async () => {
  const s = setup();
  const { run } = await s.started(5);
  // The handoff never answers: the engine "stops" with the message accepted and its turn reserved.
  const original = s.beta.integration.delivery!.dispatch;
  s.beta.integration.delivery!.dispatch = () => new Promise(() => {});
  void s.send(A2, toB2, "in flight when the engine stopped");
  await new Promise((r) => setTimeout(r, 20));
  const [flying, ...others] = Object.keys(s.turns());
  assert.deepEqual([s.turns()[flying], others.length, s.messenger.journal.get(flying)!.state], ["reserved", 0, "accepted"]);
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  // Nothing to settle while the journal still says accepted.
  assert.equal(s.runs.reconcile(), 0);

  // After the restart: the follower finds no sign of it and records uncertain; housekeeping keeps the turn.
  s.beta.integration.delivery!.dispatch = original;
  const restarted = new TeamRuns(s.db, { settings: (p) => s.claims.settings(p) });
  const messenger = new Messenger(s.db, s.integrations, {
    projects: s.projects,
    access: s.access,
    policy: () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: false }),
    limiters: (ledger, exchanges) => [exchangeBudget(exchanges), sessionRate(ledger), restarted.limiter],
  });
  assert.equal(messenger.follow(), 1);
  assert.equal(restarted.reconcile(), 1);
  assert.equal(restarted.reconcile(), 0);
  assert.deepEqual(s.turns(), { [flying]: "uncertain" });
  assert.equal(restarted.run(run.id)!.turnsUsed, 1);
  assert.equal(s.beta.dispatched.length, 0);
});

// ---- the pauses ----

test("a pause set between reserving and sending stops the message before the handoff and gives the turn back; one set during the handoff doesn't", async () => {
  for (const pause of ["run", "all"] as const) {
    const s = setup();
    const { run } = await s.started(5);
    const set = () => (pause === "run" ? s.runs.pause(run.id) : s.runs.pauseAll());
    const lift = () => (pause === "run" ? s.runs.resume(run.id) : s.runs.resumeAll());
    const reason = pause === "run" ? TEAM_REFUSALS.runPaused : TEAM_REFUSALS.pausedAll;

    // The transaction has committed (the journal says accepted, the turn is reserved) and nothing was handed over yet.
    let seen: { turns: Record<string, string>; used: number } | undefined;
    const onAccepted = (e: MessageEvent) => {
      if (e.type !== "accepted") return;
      seen = { turns: s.turns(), used: s.runs.run(run.id)!.turnsUsed };
      set();
    };
    s.messenger.on("message", onAccepted);
    const stopped = await s.send(A2, toB2, "paused before the handoff");
    s.messenger.off("message", onAccepted);
    assert.deepEqual(seen, { turns: { [stopped.id!]: "reserved" }, used: 1 });
    assert.deepEqual([stopped.state, stopped.reason], ["failed", reason]);
    assert.equal(s.beta.dispatched.length, 0, "never handed over");
    assert.equal(s.runs.run(run.id)!.turnsUsed, 0, "the turn was given back");
    assert.deepEqual(s.turns(), { [stopped.id!]: "returned" });

    // While paused, a new delivery is refused in its transaction: nothing is reserved.
    const refused = await s.send(A2, toB2, "while paused");
    assert.deepEqual([refused.state, refused.reason], ["denied", reason]);
    assert.deepEqual(s.turns(), { [stopped.id!]: "returned" });
    lift();

    // Paused during the handoff, after the last look: the handoff finishes and its turn stays used.
    s.beta.state.during = set;
    const through = await s.send(A2, toB2, "paused during the handoff");
    s.beta.state.during = null;
    assert.equal(through.state, "queued");
    assert.equal(s.beta.dispatched.length, 1);
    assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
    assert.deepEqual(s.turns(), { [stopped.id!]: "returned", [through.id!]: "used" });
    lift();
    assert.equal((await s.send(A2, toB2, "after resuming")).state, "queued");
    assert.equal(s.runs.run(run.id)!.turnsUsed, 2);
  }
});

test("pausing a run holds deliveries to its project only; Pause all holds them in every project; neither touches the owner's own messages", async () => {
  const s = setup();
  const { run } = await s.started(1);
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  s.runs.pause(run.id);
  assert.equal((await s.send(A2, toB2, "to the paused run's project")).reason, TEAM_REFUSALS.runPaused);
  assert.equal((await s.send(A3, toB1, "another project")).state, "queued");
  // The owner's message goes through the pause, and uses no turn.
  assert.equal((await s.owner(toB2, "from the owner, while the run is paused")).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 0);
  s.runs.resume(run.id);

  // At the limit: agents are refused, the owner isn't.
  const only = await s.send(A2, toB2, "the only turn");
  assert.equal(only.state, "queued");
  assert.equal((await s.send(A2, toB2, "past the limit")).reason, TEAM_REFUSALS.turnLimit);
  assert.equal((await s.owner(toB2, "from the owner, at the limit")).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);

  // Pause all: every project, run or none, Team on or off. Pausing twice is one pause.
  assert.deepEqual(s.runs.pauseAll().paused, true);
  const at = s.runs.pausedAll().at;
  assert.deepEqual(s.runs.pauseAll(), { paused: true, at });
  assert.equal((await s.send(A3, toB1, "another project, everything paused")).reason, TEAM_REFUSALS.pausedAll);
  assert.equal((await s.send(A2, toB2, "the run's project, everything paused")).reason, TEAM_REFUSALS.pausedAll);
  assert.equal((await s.owner(toB1, "from the owner, everything paused")).state, "queued");
  assert.equal(s.runs.resumeAll().paused, false);
  assert.equal((await s.send(A3, toB1, "resumed")).state, "queued");
  assert.deepEqual(
    s.runs.events(null).map((e) => e.action),
    ["pause-all", "resume-all"],
  );
  assert.deepEqual(s.turns(), { [only.id!]: "used" });
});

test("a restart while paused: the run's pause and Pause all are both still on, and lift as before", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "ac-team-restart-")), "ledger.db");
  const first = setup({ db: openDb(file) });
  const { run } = await first.started(4);
  assert.equal((await first.send(A2, toB2, "before the pause")).state, "queued");
  first.runs.pause(run.id);
  first.runs.pauseAll();
  first.db.close();

  const s = setup({ db: openDb(file) });
  const reopened = s.runs.run(run.id)!;
  assert.deepEqual([reopened.state, reopened.pausedAt !== null, reopened.turnsUsed, reopened.turnLimit], ["paused", true, 1, 4]);
  assert.equal(s.runs.pausedAll().paused, true);
  assert.equal(s.runs.reconcile(), 0);
  assert.equal((await s.send(A2, toB2, "after the restart")).reason, TEAM_REFUSALS.pausedAll);
  s.runs.resumeAll();
  assert.equal((await s.send(A2, toB2, "run still paused")).reason, TEAM_REFUSALS.runPaused);
  assert.equal(s.beta.dispatched.length, 0);
  s.runs.resume(run.id);
  assert.equal((await s.send(A2, toB2, "resumed")).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 2);
  s.db.close();
});

test("a message the owner releases while paused stays held, and uses its turn when it is released after the pause", async () => {
  const s = setup({ policy: { firstContactApproval: true } });
  const { run } = await s.started(5);
  const held = await s.send(A2, toB2, "first contact");
  assert.equal(held.state, "held");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 0, "a held message has reserved nothing");
  s.runs.pause(run.id);
  const kept = await s.messenger.approve(held.id!);
  assert.deepEqual([kept.state, kept.reason], ["held", TEAM_REFUSALS.runPaused]);
  const row = s.messenger.journal.get(held.id!)!;
  assert.deepEqual([row.state, row.text], ["held", "first contact"]);
  assert.equal(s.beta.dispatched.length, 0);
  s.runs.resume(run.id);
  assert.equal((await s.messenger.approve(held.id!)).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  assert.deepEqual(s.turns(), { [held.id!]: "used" });
});

test("a reply that waits for get_replies uses no turn; its native fallback reserves one, and waits while paused", async () => {
  const s = setup();
  const { run } = await s.started(5);
  s.alpha.state.turn.a1 = true;
  const request = await s.send(A1, toB2, "question", { replyDelivery: "pull" });
  assert.equal(request.state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  s.seen(s.beta, request.id!);
  const reply = await s.send(B2, null, "answer", { replyTo: request.id! });
  assert.equal(reply.state, "retrievable");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1, "waiting for the requester's own turn starts none");

  // The requester's turn is over and the run is paused: the reply keeps waiting, and can still be collected.
  s.alpha.state.turn.a1 = false;
  s.runs.pause(run.id);
  assert.equal(await s.messenger.followPulls(), 0);
  assert.equal(s.messenger.journal.get(reply.id!)!.state, "retrievable");
  assert.equal(s.alpha.dispatched.length, 0);
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  s.runs.resume(run.id);
  assert.equal(await s.messenger.followPulls(), 1);
  assert.equal(s.messenger.journal.get(reply.id!)!.state, "queued");
  assert.deepEqual(
    s.alpha.dispatched.map((d) => d.id),
    [reply.id],
  );
  assert.equal(s.runs.run(run.id)!.turnsUsed, 2);
  assert.deepEqual(s.turns(), { [request.id!]: "used", [reply.id!]: "used" });

  // At the limit it waits the same way; collected by get_replies instead, it never uses a turn.
  s.runs.setLimit(run.id, 3);
  s.alpha.state.turn.a1 = true;
  const second = await s.send(A1, toB2, "another question", { replyDelivery: "pull" });
  s.seen(s.beta, second.id!);
  const answer = await s.send(B2, null, "another answer", { replyTo: second.id! });
  assert.equal(s.runs.run(run.id)!.turnsUsed, 3);
  s.alpha.state.turn.a1 = false;
  assert.equal(await s.messenger.followPulls(), 0);
  assert.equal(s.messenger.journal.get(answer.id!)!.state, "retrievable");
  const pulled = await s.messenger.getReplies({ caller: A1, messageId: second.id });
  assert.deepEqual(
    pulled.replies.map((r) => [r.id, r.state]),
    [[answer.id, "retrieved"]],
  );
  assert.equal(s.runs.run(run.id)!.turnsUsed, 3);
});

// ---- Workstream delivery isolation ----

function scoped(opts: Parameters<typeof setup>[0] = {}) {
  const s = setup(opts);
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const a = deliveryRun(s.db, s.ids.P1, "alpha:a1", 12);
  const b = deliveryRun(s.db, s.ids.P1, "beta:b2", 20);
  const c = deliveryRun(s.db, s.ids.P1, "alpha:a2", 3);
  const used = () => [a, b, c].map(({ id }) => s.runs.run(id)!.turnsUsed);
  const remove = (run: string) => s.db.prepare("UPDATE team_runs SET leader = NULL WHERE id = ?").run(run);
  const restore = ({ id, leader }: typeof a) => s.db.prepare("UPDATE team_runs SET leader = ? WHERE id = ?").run(leader, id);
  s.alpha.sessions.free = P1;
  s.beta.sessions.free = P1;
  return { ...s, a, b, c, used, remove, restore };
}
const unassigned = who("alpha", "free", P1);

test("workstream delivery counts once, keeps three budgets independent, and never uses the sender's budget", async () => {
  const s = scoped({ policy: { sendsPerMinute: 60 } });
  for (let i = 0; i < 12; i++) {
    const sent = await s.send(A2, toA1, "for A");
    assert.equal(sent.state, "queued", sent.reason);
    s.seen(s.alpha, sent.id!);
    assert.deepEqual(s.used(), [i + 1, 0, 0]);
  }
  await settleStarted(s.db, s.integrations);
  assert.equal((await s.send(A2, toA1, "over A's limit")).state, "denied");
  s.runs.pause(s.a.id);
  assert.equal((await s.send(A1, toB2, "paused sender")).state, "denied");
  assert.equal((await s.send(A2, toA1, "paused recipient")).state, "denied");
  for (let i = 0; i < 20; i++) {
    const sent = await s.send(A2, toB2, "for B");
    assert.equal(sent.state, "queued", sent.reason);
    s.seen(s.beta, sent.id!);
    assert.deepEqual(s.used(), [12, i + 1, 0]);
  }
  assert.equal((await s.send(unassigned, toB2, "over B's limit")).state, "denied");
  const direct = await s.owner(toA1, "from owner");
  assert.equal(direct.state, "queued");
  s.seen(s.alpha, direct.id!);
  await settleStarted(s.db, s.integrations);
  s.runs.stop(s.a.id);
  assert.equal((await s.send(A2, toA1, "no run left to charge")).state, "denied");
  const unrelated = await s.send(unassigned, { agent: "beta", sessionId: "free" }, "unrelated");
  assert.equal(unrelated.state, "queued");
  s.seen(s.beta, unrelated.id!);
  await settleStarted(s.db, s.integrations);
  assert.equal((await s.send(unassigned, { agent: "alpha", sessionId: "a2" }, "for C")).state, "queued");
  assert.deepEqual(s.used(), [12, 20, 1]);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), 33);
});

test("workstream delivery ignores a forged thread and cannot follow a recipient into another approved project", async () => {
  const s = scoped();
  const forged = await threadMessage(s.a.scope, "for a different workstream");
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(s.ids.P2, "alpha:a3", "leader-2")).designation;
  const other = s.runs.start(s.ids.P2, { goal: "Elsewhere", leader });
  s.projects.allow(s.ids.P1, s.ids.P2);
  s.projects.approvePair("alpha:a2", "beta:b2");
  const g = gate();
  s.beta.state.preparing = g.promise;
  s.beta.integration.sessions!.folderNow = (id) => s.beta.sessions[id] ?? null;
  const pending = s.send(A2, toB2, forged);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(s.used(), [0, 1, 0]);
  s.beta.sessions.b2 = P2;
  g.open();
  assert.equal((await pending).state, "failed");
  assert.deepEqual(s.used(), [0, 0, 0]);
  assert.equal(s.runs.run(other.id)!.turnsUsed, 0);
  assert.equal(s.beta.dispatched.length, 0);
  assert.equal((await s.send(A2, { agent: "beta", sessionId: "free" }, forged)).state, "denied");
  s.beta.sessions.b2 = P1;
  assert.equal((await s.send(A2, toB2, forged)).state, "queued");
  assert.deepEqual(s.used(), [0, 1, 0]);
});

test("workstream delivery freezes both generations before eligibility and first contact, including a no-run sender", async () => {
  for (const side of ["sender", "recipient", "none", "new run"] as const) {
    const s = scoped({ policy: { firstContactApproval: true } });
    if (side === "none") s.remove(s.a.id);
    const held = await s.send(A1, toB2, "approval needed");
    assert.equal(held.state, "held", held.reason);
    if (side === "new run") {
      s.runs.stop(s.b.id);
      s.b.start();
    } else {
      const endpoint = side === "recipient" ? s.b : s.a;
      if (side !== "none") s.remove(endpoint.id);
      s.restore(endpoint);
    }
    const result = await s.messenger.approve(held.id!);
    assert.equal(result.state, "denied", side);
    assert.equal(s.projects.pairApproved("alpha:a1", "beta:b2"), false);
    assert.equal(s.messenger.journal.get(held.id!)!.text, null);
    assert.deepEqual(s.used(), [0, 0, 0]);
  }
  const s = scoped();
  const g = gate();
  s.beta.state.gate = g.promise;
  const waiting = s.send(A1, toB2, "eligible later");
  s.remove(s.a.id);
  s.restore(s.a);
  g.open();
  assert.equal((await waiting).state, "denied");
  assert.deepEqual(s.used(), [0, 0, 0]);
});

test("workstream delivery returns a failed debit once after a handover, rejects resend and guards a queued prompt", async () => {
  const s = scoped();
  const g = gate();
  s.beta.state.preparing = g.promise;
  const waiting = s.send(A1, toB2, "waiting on a native client");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(s.used(), [0, 1, 0]);
  assert.equal(deliveryDraining(s.db, "beta:b2"), true);
  s.runs.stop(s.a.id);
  const next = s.a.start();
  g.open();
  const failed = await waiting;
  assert.equal(failed.state, "failed");
  assert.equal(deliveryDraining(s.db, "beta:b2"), false);
  assert.equal((await s.messenger.sendAgain(failed.id!, "again")).state, "denied");
  assert.equal(s.runs.run(next)!.turnsUsed, 0);
  assert.equal(s.beta.dispatched.length, 0);
  assert.equal(s.turns()[failed.id!], "returned");
  let dequeue!: () => string | undefined;
  s.beta.integration.delivery!.dispatch = async (_session, message, opts) => {
    dequeue = opts.beforePrompt!;
    return { state: "queued", receipt: message.id };
  };
  const queued = await s.send(A1, toB2, "a local queue");
  assert.equal(queued.state, "queued");
  assert.equal(dequeue(), undefined);
  assert.deepEqual(s.used(), [0, 1, 0]);
  s.runs.pause(next);
  const reason = dequeue();
  assert.ok(reason);
  s.beta.evidence.set(queued.id!, { failed: reason });
  s.messenger.follow();
  s.messenger.follow();
  assert.equal(s.turns()[queued.id!], "returned");
  assert.deepEqual(s.used(), [0, 0, 0]);
});

test("workstream delivery keeps the original exchange across late replies, first and repeated pull and native fallback", async () => {
  for (const action of ["late reply", "pull", "again", "fallback", "stale fallback"] as const) {
    const s = scoped();
    s.alpha.state.turn.a1 = true;
    const request = await s.send(A1, toB2, "question", { replyDelivery: "pull" });
    s.seen(s.beta, request.id!);
    await settleStarted(s.db, s.integrations);
    const pull = async () => (await s.messenger.getReplies({ caller: A1, messageId: request.id })).replies;
    if (action === "late reply") {
      s.runs.stop(s.a.id);
      deliveryRun(s.db, s.ids.P1, "alpha:a1");
    }
    const reply = await s.send(B2, null, "answer", { replyTo: request.id! });
    if (action === "late reply") {
      assert.equal(reply.state, "denied");
      continue;
    }
    assert.equal(reply.state, "retrievable", reply.reason);
    if (action === "again") assert.match((await pull())[0].text!, /answer/);
    if (action === "fallback") {
      s.alpha.state.turn.a1 = false;
      s.runs.pause(s.b.id);
      assert.equal(await s.messenger.followPulls(), 0);
      s.runs.resume(s.b.id);
      assert.equal(await s.messenger.followPulls(), 1);
      assert.equal(await s.messenger.followPulls(), 0);
      assert.deepEqual(s.used(), [1, 1, 0]);
      continue;
    }
    s.runs.stop(s.b.id);
    s.b.start();
    if (action === "stale fallback") {
      s.alpha.state.turn.a1 = false;
      assert.equal(await s.messenger.followPulls(), 0);
    }
    assert.equal(
      (await pull()).some((r) => r.text),
      false,
    );
    assert.deepEqual(s.used(), [0, 1, 0]);
    assert.equal(s.alpha.dispatched.length, 0);
  }
});

test("workstream delivery keeps uncertain spend and the draining hold across restart and journal cleanup", async (t) => {
  const file = join(root, "delivery-restart.db");
  const s = scoped({ db: openDb(file) });
  s.beta.state.next = "uncertain";
  const sent = await s.send(A1, toB2, "unknown handoff");
  assert.equal(sent.state, "uncertain", sent.reason);
  s.runs.stop(s.b.id);
  s.db.close();
  const later = setup({ db: openDb(file) });
  t.after(() => later.db.close());
  assert.equal(later.runs.reconcile(), 0);
  assert.equal(later.turns()[sent.id!], "uncertain");
  assert.equal(deliveryDraining(later.db, "beta:b2"), true);
  later.messenger.retain(Date.now() + (later.policy.metadataRetentionDays + 1) * 86400000);
  assert.equal(later.messenger.journal.get(sent.id!), undefined);
  assert.equal(deliveryDraining(later.db, "beta:b2"), true);
  assert.equal(later.runs.run(s.b.id)!.turnsUsed, 1);
  assert.equal(later.beta.dispatched.length, 0);
});

test("workstream delivery keeps the checkout reserved if evidence of a queued prompt vanishes", async () => {
  const s = scoped();
  const sent = await s.send(A1, toB2, "queued");
  assert.equal(sent.state, "queued");
  s.beta.evidence.set(sent.id!, "unknown");
  s.messenger.follow();
  assert.equal(s.messenger.journal.get(sent.id!)!.state, "uncertain");
  assert.equal(s.turns()[sent.id!], "used");
  s.runs.stop(s.b.id);
  s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
  assert.equal(s.messenger.journal.get(sent.id!), undefined);
  assert.equal(deliveryDraining(s.db, "beta:b2"), true);
  assert.throws(() => s.b.start(), /Team session unavailable/);
  s.runs.stop(s.a.id);
  s.runs.stop(s.c.id);
  const project = s.ids.P1;
  const restarted = new TeamRuns(s.db, { integrations: s.integrations, settings: (p) => s.claims.settings(p) });
  const [held] = restarted.execution(project).unresolved!;
  assert.equal(held.id, "delivery:" + sent.id);
  assert.equal(held.run, s.b.id);
  assert.throws(() => restarted.setExecution(project, "single", 1), { code: "run-open" });
  await assert.rejects(restarted.resolveHandoff("elsewhere", held.id), { code: "stale" });
  s.beta.state.turn.b2 = true;
  await assert.rejects(restarted.resolveHandoff(project, held.id), { code: "stale" });
  s.beta.state.turn.b2 = false;
  s.db.prepare("INSERT INTO turn_records(session,started_at) VALUES('beta:b2',1)").run();
  await assert.rejects(restarted.resolveHandoff(project, held.id), { code: "stale" });
  s.db.prepare("UPDATE turn_records SET ended_at=2,ended='finished',closed_by='log' WHERE session='beta:b2'").run();
  await restarted.resolveHandoff(project, held.id);
  await assert.rejects(restarted.resolveHandoff(project, held.id), { code: "stale" });
  assert.equal(deliveryDraining(s.db, "beta:b2"), false);
  assert.equal(s.turns()[sent.id!], "used");
  assert.equal(s.db.prepare("SELECT count(*) n FROM audit_log WHERE action='work-resolve-handoff' AND subject=?").get(String(held.id))?.n, 1);
  restarted.setExecution(project, "single", 1);
  assert.equal(restarted.execution(project).mode, "single");
  s.db.close();
});

for (const route of ["plain", "legacy", "unplaced", "unknown before opt-in", "off"] as const)
  test("workstream delivery tracks the desktop owner reply channel through " + route, async () => {
    const unplaced = route === "unplaced" || route === "unknown before opt-in";
    let state: "waiting" | "started" | "refused" = "waiting";
    const s = setup({
      betaProof: () => ({ source: "subscription", paidFallback: false }),
      betaReplies: {
        status: (_session, id) => ({ id, state }),
        send: () => (unplaced ? { error: "after handoff", uncertain: true } : { id: "pending" }),
      },
    });
    const p = s.ids.P1,
      key = "beta:b2";
    s.claims.setSettings(p, { team: "ask", mode: "ask" });
    const enable = () => s.runs.setExecution(p, "workstreams", 0);
    if (!unplaced) s.db.prepare("INSERT INTO sessions(key,agent,session_id,cwd,updated_at) VALUES(?,'beta','b2',?,1)").run(key, P1);
    if (route === "unplaced") enable();
    if (route === "legacy") await s.claims.designate(p, key, "leader-2");
    const check = route === "legacy" ? () => leadingRefusal(s.runs, { project: p, run: null }, key)?.error : undefined;
    assert.equal(check?.(), undefined);
    const sent = await s.integrations.get("beta")!.replies!.send("b2", "desktop reply", undefined, undefined, check);
    assert.equal(s.count("SELECT count(*) n FROM team_draining WHERE session='beta:b2'"), 1);
    if (unplaced) {
      if (route === "unknown before opt-in") enable();
      assert.ok("error" in sent);
      const [held] = s.runs.execution(p).unresolved!;
      assert.equal(held.unplaced, 1);
      assert.throws(() => deliveryRun(s.db, p, key), /Team session unavailable/);
      s.beta.state.turn.b2 = true;
      await assert.rejects(s.runs.resolveHandoff(p, held.id), { code: "stale" });
      s.beta.state.turn.b2 = false;
      await s.runs.resolveHandoff(p, held.id);
      assert.equal(s.count("SELECT count(*) n FROM audit_log WHERE action='work-resolve-handoff'"), 1);
      assert.ok(deliveryRun(s.db, p, key));
    } else {
      assert.ok("id" in sent);
      assert.throws(enable, { code: "run-open" });
      if (route === "off") {
        s.claims.setSettings(p, { team: "off", mode: "ask" });
        const before = s.db.prepare("SELECT * FROM team_prompt_handoffs").all();
        state = "refused";
        s.claims.sweep();
        assert.deepEqual(s.db.prepare("SELECT * FROM team_prompt_handoffs").all(), before);
        s.claims.setSettings(p, { team: "ask", mode: "ask" });
      }
      state = route === "plain" ? "started" : "refused";
      s.claims.sweep();
      if (state === "started") {
        s.beta.state.turn.b2 = true;
        await settleStarted(s.db, s.integrations);
        assert.throws(enable, { code: "run-open" });
        s.beta.state.turn.b2 = false;
        await settleStarted(s.db, s.integrations);
      }
      assert.equal(enable().mode, "workstreams");
    }
    assert.equal(s.count("SELECT count(*) n FROM team_turns"), 0);
    s.db.close();
  });

for (const mode of ["single", "scoped"] as const)
  test("workstream delivery cannot release a local owner dispatch on Team Off and re-enable before its billing guard returns in " + mode, async () => {
    const reached = gate();
    const release = gate();
    let sent = 0;
    const s = setup({
      betaProof: () => ({ source: "subscription", paidFallback: false }),
      betaReplies: {
        send: () => {
          sent++;
          return { id: "late" };
        },
        status: (_session, id) => ({ id, state: "waiting" }),
      },
    });
    const project = s.ids.P1;
    s.claims.setSettings(project, { team: "ask", mode: "ask" });
    s.db.prepare("INSERT INTO sessions(key,agent,session_id,cwd,updated_at) VALUES('beta:b2','beta','b2',?,1)").run(P1);
    const expectedRuns = mode === "scoped" ? ["alpha:a1", "beta:b2", "alpha:a2"].map((session) => deliveryRun(s.db, project, session).id) : [];
    s.integrations.beforeHandoff = () => {
      reached.open();
      return release.promise;
    };
    const old = s.integrations.get("beta")!.replies!.send("b2", "old reply");
    await reached.promise;
    s.claims.setSettings(project, { team: "off", mode: "ask", expectedRuns });
    s.claims.setSettings(project, { team: "ask", mode: "ask" });
    s.beta.state.turn.b2 = false;
    const ref = s.db.prepare("SELECT id FROM team_prompt_handoffs WHERE session='beta:b2' AND uncertain=1").get()!.id;
    assert.equal(sent, 0);
    await assert.rejects(s.runs.resolveHandoff(project, ref), { code: "stale" });
    assert.equal(s.runs.execution(project).unresolved, undefined);
    if (mode === "single") assert.throws(() => s.runs.setExecution(project, "workstreams", 0), { code: "run-open" });
    else assert.throws(() => deliveryRun(s.db, project, "beta:b2"), /Team session unavailable/);
    release.open();
    assert.deepEqual(await old, { id: "late" });
    assert.equal(sent, 1);
    assert.equal(s.count("SELECT count(*) n FROM team_draining WHERE session='beta:b2'"), 1, "the channel is still waiting");
    await assert.rejects(s.runs.resolveHandoff(project, ref), { code: "stale" });
    s.db.close();
  });

test("workstream delivery keeps a desktop receipt that arrived while Team was Off until the channel drains", async () => {
  const reached = gate(),
    release = gate();
  let state: "waiting" | "taken" | "refused" = "waiting";
  const s = scoped({
    betaProof: () => ({ source: "subscription", paidFallback: false }),
    betaReplies: {
      send: () => ({ id: "late" }),
      status: (_session, id) => (id === "late" ? { id, state } : undefined),
    },
  });
  const project = s.ids.P1;
  s.integrations.beforeHandoff = () => {
    reached.open();
    return release.promise;
  };
  const sending = s.integrations.get("beta")!.replies!.send("b2", "late reply");
  await reached.promise;
  s.claims.setSettings(project, { team: "off", expectedRuns: [s.a.id, s.b.id, s.c.id] });
  const holds = () => s.db.prepare("SELECT * FROM team_prompt_handoffs").all();
  const before = holds(),
    ref = before[0]!.id;
  release.open();
  assert.deepEqual(await sending, { id: "late" });
  assert.deepEqual(holds(), before, "Team records stay frozen");
  s.claims.setSettings(project, { team: "ask" });
  s.beta.state.turn.b2 = false;
  for (const step of ["waiting", "taken"] as const) {
    state = step;
    await assert.rejects(s.runs.resolveHandoff(project, ref), { code: "stale" });
    s.claims.sweep();
    assert.equal(s.runs.execution(project).unresolved, undefined);
    assert.throws(() => deliveryRun(s.db, project, "beta:b2"), /Team session unavailable/);
  }
  state = "refused";
  s.claims.sweep();
  assert.equal(holds().length, 0);
  assert.equal(s.count("SELECT count(*) n FROM owner_reply_receipts"), 0);
  assert.ok(deliveryRun(s.db, project, "beta:b2"));
  s.db.close();
});

test("workstream delivery remembers an already observed or expired prompt before idle single mode opts in", async () => {
  for (const source of ["owner", "ordinary"]) {
    for (const outcome of ["observed", "expired"]) {
      const s = setup();
      const p = s.ids.P1;
      s.claims.setSettings(p, { team: "ask", mode: "ask" });
      const sent = source === "owner" ? await s.owner(toB2, "single") : await s.send(A1, toB2, "single");
      assert.equal(sent.state, "queued");
      s.beta.state.turn.b2 = true;
      if (outcome === "observed") {
        s.seen(s.beta, sent.id!);
        await settleStarted(s.db, s.integrations);
      } else {
        s.beta.evidence.set(sent.id!, "unknown");
        s.messenger.follow();
        s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
      }
      s.runs.setExecution(p, "workstreams", 0);
      const a = deliveryRun(s.db, p, "alpha:a1");
      plannedFor(s, a.id);
      const assign = () => s.runs.setAgent("next", "beta:b2");
      assert.throws(assign, { code: "participant-unavailable" });
      s.beta.state.turn.b2 = false;
      if (outcome === "observed") await settleStarted(s.db, s.integrations);
      else await s.runs.resolveHandoff(p, s.runs.execution(p).unresolved![0].id);
      assert.equal(assign().agent, "beta:b2");
      assert.equal(s.runs.run(a.id)!.turnsUsed, 0);
      s.db.close();
    }
  }
});

test("workstream delivery keeps a bound prompt busy across Team or claims Off until the client reports idle", async () => {
  for (const toggle of ["team", "mode"] as const) {
    const s = scoped();
    const p = s.ids.P1;
    const sent = await s.send(A1, toB2, "still working");
    assert.equal(sent.state, "queued");
    s.claims.setSettings(p, { [toggle]: "off", expectedRuns: [s.a.id, s.b.id, s.c.id] });
    const holds = () => s.db.prepare("SELECT * FROM team_prompt_handoffs").all();
    const frozen = holds();
    s.beta.state.turn.b2 = true;
    s.seen(s.beta, sent.id!);
    await settleStarted(s.db, s.integrations);
    assert.deepEqual(holds(), frozen);
    assert.equal(s.count("SELECT count(*) n FROM team_draining WHERE session='beta:b2'"), 1);
    s.claims.setSettings(p, { team: "ask", mode: "ask" });
    s.claims.sweep();
    await settleStarted(s.db, s.integrations);
    if (toggle === "mode") {
      s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
      assert.equal(s.messenger.journal.get(sent.id!), undefined);
    }
    const restart = () =>
      s.runs.start(p, { scope: s.b.scope, leader: s.b.leader, goal: "new", epoch: s.runs.execution(p).targets.find((t) => t.scope === s.b.scope)!.epoch });
    // Claims Off revokes designations. A fresh designation must still be
    // unable to take the same busy session, even via a direct ledger insert.
    if (toggle === "team") assert.throws(restart, { code: "participant-unavailable" });
    else assert.throws(() => deliveryRun(s.db, p, "beta:b2"), /Team session unavailable/);
    assert.deepEqual(s.used(), [0, 1, 0]);
    s.beta.state.turn.b2 = false;
    await settleStarted(s.db, s.integrations);
    assert.equal(s.count("SELECT count(*) n FROM team_draining WHERE session='beta:b2'"), 0);
    assert.equal(s.runs.execution(p).unresolved, undefined);
    const fresh = toggle === "team" ? restart() : s.runs.run(deliveryRun(s.db, p, "beta:b2").id)!;
    assert.equal(fresh.turnsUsed, 0);
    assert.deepEqual(s.used(), [0, 1, 0]);
    s.db.close();
  }
});

test("workstream delivery cannot clear a retained message before dispatch or while its native queue still reports pending", async () => {
  const s = scoped();
  const project = s.ids.P1;
  const reached = gate(),
    release = gate();
  s.messenger.on("message", (event) => {
    if (event.type === "accepted") reached.open();
  });
  s.beta.state.preparing = release.promise;
  const pending = s.send(unassigned, { agent: "beta", sessionId: "free" }, "ordinary prompt");
  await reached.promise;
  s.claims.setSettings(project, { team: "off", expectedRuns: [s.a.id, s.b.id, s.c.id] });
  s.claims.setSettings(project, { team: "ask" });
  const ref = s.db.prepare("SELECT id FROM team_prompt_handoffs WHERE session='beta:free' AND uncertain=1").get()!.id;
  assert.equal(s.beta.dispatched.length, 0);
  await assert.rejects(s.runs.resolveHandoff(project, ref), { code: "stale" });
  release.open();
  const message = await pending;
  assert.equal(message.state, "queued");
  s.messenger.follow();
  await assert.rejects(s.runs.resolveHandoff(project, ref), { code: "stale" });
  assert.throws(() => deliveryRun(s.db, project, "beta:free"), /Team session unavailable/);
  s.beta.evidence.set(message.id!, "unknown");
  s.messenger.follow();
  await s.runs.resolveHandoff(project, ref);
  assert.ok(deliveryRun(s.db, project, "beta:free"));
  assert.deepEqual(s.used(), [0, 0, 0]);
  s.db.close();
});

test("workstream delivery has one lasting owner decision across Off before and after journal expiry", async () => {
  for (const source of ["first", "previous", "bound"]) {
    for (const expire of [false, true]) {
      const s = scoped();
      const p = s.ids.P1;
      if (source === "previous") s.remove(s.b.id);
      const to = source === "first" ? { agent: "beta", sessionId: "free" } : toB2;
      const sent = await s.send(source === "bound" ? A1 : unassigned, to, "uncertain");
      assert.equal(sent.state, "queued");
      s.beta.evidence.set(sent.id!, "unknown");
      s.messenger.follow();
      s.claims.setSettings(p, { team: "off", expectedRuns: [s.a.id, s.b.id, s.c.id] });
      if (expire) s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
      s.claims.setSettings(p, { team: "ask", mode: "ask" });
      s.claims.sweep();
      const held = s.runs.execution(p).unresolved!;
      assert.equal(held.length, 1);
      assert.equal(held[0].run, source === "bound" ? s.b.id : null);
      // A reconnect can prove this submission is still active even after a switch-off snapshot.
      s.beta.integration.delivery!.pendingActive = (session, id) => session === to.sessionId && id === sent.id;
      assert.equal(s.runs.execution(p).unresolved, undefined);
      await assert.rejects(s.runs.resolveHandoff(p, held[0].id), { code: "stale" });
      s.beta.integration.delivery!.pendingActive = () => false;
      await s.runs.resolveHandoff(p, held[0].id);
      assert.equal(s.runs.execution(p).unresolved, undefined);
      assert.equal(s.count("SELECT count(*) n FROM audit_log WHERE action='work-resolve-handoff'"), 1);
      const key = "beta:" + to.sessionId;
      assert.equal(deliveryDraining(s.db, key), false);
      await assert.rejects(s.runs.resolveHandoff(p, held[0].id), { code: "stale" });
      if (!expire) s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
      assert.equal(deliveryDraining(s.db, key), false);
      assert.deepEqual(s.used(), [0, source === "bound" ? 1 : 0, 0]);
      assert.ok(deliveryRun(s.db, p, key));
      s.db.close();
    }
  }
});

test("workstream delivery carries a pending legacy or owner prompt across opt-in through client idle or explicit reconciliation", async () => {
  for (const source of ["owner", "ordinary", "upgrade", "known"]) {
    for (const result of ["observed", "expired"]) {
      const legacy = source === "upgrade";
      const db = legacy
        ? openDb(
            ":memory:",
            MIGRATIONS.filter((m) => m.version < 46),
          )
        : openDb(":memory:");
      if (legacy) {
        db.prepare(`INSERT INTO agent_messages(id,schema,exchange_id,idempotency_key,grant_session,from_principal,
          to_agent,to_session,state,created_at,updated_at,accepted_at)
          VALUES('pending','v1','old','old','old','{}','beta','b2','queued',1,1,1)`).run();
        migrate(db);
      }
      const s = setup({ db });
      const p = s.ids.P1;
      s.claims.setSettings(p, { team: "ask", mode: "ask" });
      // A running single Team already checks placements. Idle single mode
      // never looks up a folder on Team's behalf. Its queue is carried over.
      const known = source === "known";
      const prior = known ? await s.started() : null;
      const id = legacy ? "pending" : (source === "ordinary" ? await s.send(A1, toB2, "ordinary") : await s.owner(toB2, "owner")).id!;
      if (prior) s.runs.stop(prior.run.id);
      assert.equal(s.messenger.journal.get(id)!.state, "queued");
      const enable = () => s.runs.setExecution(p, "workstreams", 0);
      if (!known) enable();
      else assert.throws(enable, { code: "run-open" });
      const assign = () => deliveryRun(db, p, "beta:b2");
      if (!known) assert.throws(assign, /Team session unavailable/);
      if (result === "observed") {
        s.beta.state.turn.b2 = true;
        if (legacy) db.prepare("UPDATE agent_messages SET state='observed' WHERE id=?").run(id);
        else s.seen(s.beta, id);
        await settleStarted(db, s.integrations);
        if (!known) assert.throws(assign, /Team session unavailable/);
        else assert.throws(enable, { code: "run-open" });
        s.beta.state.turn.b2 = false;
        await settleStarted(db, s.integrations);
      } else {
        if (legacy) db.prepare("UPDATE agent_messages SET state='uncertain' WHERE id=?").run(id);
        else {
          s.beta.evidence.set(id, "unknown");
          s.messenger.follow();
        }
        s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
        assert.equal(s.messenger.journal.get(id), undefined);
        if (!known) assert.throws(assign, /Team session unavailable/);
        else assert.throws(enable, { code: "run-open" });
        const [held] = s.runs.execution(p).unresolved!;
        assert.equal(!!held.unplaced, !known);
        assert.equal(held.run, null);
        await s.runs.resolveHandoff(p, held.id);
      }
      if (known) enable();
      assert.ok(assign());
      assert.equal(s.count("SELECT count(*) n FROM team_turns"), 0);
      db.close();
    }
  }
});

test("workstream delivery blocks in-flight pre-opt-in reuse, and a legacy hold or exchange cannot follow a new membership", async () => {
  for (const outcome of ["accepted", "queued", "observed", "held"] as const) {
    const s = setup({ policy: { firstContactApproval: outcome === "held" } });
    const g = gate();
    if (outcome === "accepted") s.beta.state.preparing = g.promise;
    const sending = s.send(A1, toB2, "pre-opt-in");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const sent = outcome === "accepted" ? undefined : await sending;
    if (outcome === "observed") s.seen(s.beta, sent!.id!);
    s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
    if (outcome === "accepted" || outcome === "queued") {
      assert.equal(deliveryDraining(s.db, "beta:b2"), true);
      assert.throws(() => deliveryRun(s.db, s.ids.P1, "beta:b2"), /Team session unavailable/);
      g.open();
      const done = await sending;
      assert.equal(done.state, "queued");
      s.seen(s.beta, done.id!);
      assert.equal(deliveryDraining(s.db, "beta:b2"), false);
      continue;
    }
    const b = deliveryRun(s.db, s.ids.P1, "beta:b2");
    if (outcome === "held") {
      assert.equal((await s.messenger.approve(sent!.id!)).state, "denied");
      assert.equal(s.projects.pairApproved("alpha:a1", "beta:b2"), false);
    } else {
      assert.equal((await s.send(B2, null, "late answer", { replyTo: sent!.id! })).state, "denied");
    }
    assert.equal(s.runs.run(b.id)!.turnsUsed, 0);
  }
});

test("workstream delivery holds observed work before turn ingestion and after stop until verified idle", async () => {
  const s = scoped();
  const sent = await s.send(A2, toB2, "held through ingestion");
  assert.equal(sent.state, "queued");
  s.beta.state.turn.b2 = true;
  s.seen(s.beta, sent.id!);
  assert.equal(checkoutHeld(s.db, s.a.id, "alpha:a1", P1), true);
  s.runs.stop(s.b.id);
  await settleStarted(s.db, s.integrations);
  assert.equal(checkoutHeld(s.db, s.a.id, "alpha:a1", P1), true);
  assert.throws(() => s.b.start(), /Team session unavailable/);
  const delivery = s.integrations.get("beta")!.delivery!;
  const active = delivery.turnActive;
  delivery.turnActive = () => "unknown";
  await settleStarted(s.db, s.integrations);
  assert.throws(() => s.b.start(), /Team session unavailable/);
  delivery.turnActive = active;
  s.beta.state.turn.b2 = false;
  await settleStarted(s.db, s.integrations);
  assert.equal(checkoutHeld(s.db, s.a.id, "alpha:a1", P1), false);
  assert.ok(s.b.start());
  s.db.close();
});

test("workstream delivery protects a live checkout beyond 30 minutes across aliases, stop and nested folders, permitting verified separate worktrees", () => {
  const s = linkedRepo();
  const { db, project } = s;
  s.claims.setSettings(project, { mode: "ask", team: "ask" });
  const a = deliveryRun(db, project, "beta:w1");
  const b = deliveryRun(db, project, "beta:w2");
  for (const w of [s.w1, s.w2]) writeFileSync(join(dirname(w.commondir), "HEAD"), "ref: refs/heads/work\n");
  const nested = join(s.w1.folder, "subdir");
  mkdirSync(nested);
  const alias = join(dirname(s.w1.folder), "alias");
  symlinkSync(nested, alias, "junction");
  db.prepare("INSERT INTO turn_records(session,started_at,folder) VALUES ('beta:w1',?,?)").run(Date.now() - 60 * 60 * 1000, s.w1.folder);
  const verified = checkouts({ projects: s.projects, identify: directoryId });
  const held = (folder: string) => checkoutHeld(db, b.id, "beta:w2", folder, verified.verify);
  assert.ok(held(alias));
  assert.ok(held(nested));
  assert.ok(held(join(s.w1.folder, "unknown")));
  assert.equal(held(s.w2.folder), false);
  s.runs.stop(a.id);
  assert.ok(held(nested));
  assert.throws(() => deliveryRun(db, project, "beta:w1"), /Team session unavailable/);
  db.prepare("UPDATE turn_records SET ended_at=?,ended='finished',closed_by='log' WHERE session='beta:w1'").run(Date.now());
  assert.equal(held(alias), false);
  db.close();
});

test("workstream delivery holds a conflicting checkout until the previous queue drains", async () => {
  const s = scoped();
  const toA = await s.send(A2, toA1, "one checkout");
  assert.throws(
    () => s.db.prepare("INSERT INTO team_turns(message, run, state, reserved_at, handed_at) VALUES (?, ?, 'reserved', 1, 1)").run(toA.id!, s.b.id),
    /original run and recipient/,
  );
  assert.throws(() => s.db.prepare("DELETE FROM team_delivery_bindings WHERE message = ?").run(toA.id!), /stays with its message/);
  const blocked = await s.send(A2, toB2, "same checkout");
  assert.equal(blocked.state, "denied");
  assert.match(blocked.reason!, /checkout/);
  assert.deepEqual(s.used(), [1, 0, 0]);
  s.seen(s.alpha, toA.id!);
  await settleStarted(s.db, s.integrations);
  assert.equal((await s.send(A2, toB2, "free checkout")).state, "queued");
  assert.deepEqual(s.used(), [1, 1, 0]);
});

function plannedFor(s: ReturnType<typeof setup>, run: string, agent?: string) {
  const [task] = s.ws.create([{ id: "next", title: "Next", objective: "check", acceptance: ["works"], project: s.ids.P1 }]);
  s.runs.recordTask(run, { task: "next", key: "next", revision: task.revision, agent });
}

test("workstream delivery protects a first-time candidate through observation and journal expiry without a debit", async () => {
  for (const kind of ["observed", "retained", "owner"]) {
    const s = scoped();
    plannedFor(s, s.a.id);
    const candidate = { agent: "beta", sessionId: "free" };
    const sent = kind === "owner" ? await s.owner(candidate, "owner") : await s.send(unassigned, candidate, "ordinary");
    assert.equal(sent.state, "queued");
    const assign = () => s.runs.setAgent("next", "beta:free");
    assert.throws(assign, { code: "participant-unavailable" });
    if (kind === "retained") {
      s.beta.evidence.set(sent.id!, "unknown");
      s.messenger.follow();
      s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
      assert.equal(s.messenger.journal.get(sent.id!), undefined);
      assert.throws(assign, { code: "participant-unavailable" });
      const [held] = s.runs.execution(s.ids.P1).unresolved!;
      assert.equal(held.run, null);
      assert.equal(held.session, "beta:free");
      await s.runs.resolveHandoff(s.ids.P1, held.id);
    } else {
      s.beta.state.turn.free = true;
      s.seen(s.beta, sent.id!);
      await settleStarted(s.db, s.integrations);
      assert.throws(assign, { code: "participant-unavailable" });
      s.beta.state.turn.free = false;
      await settleStarted(s.db, s.integrations);
    }
    assert.equal(assign().agent, "beta:free");
    assert.deepEqual(s.used(), [0, 0, 0]);
    s.db.close();
  }
});

test("workstream delivery checks the actual checkout origin with a former participant or a first-time candidate", async () => {
  for (const kind of ["same", "previous", "first"]) {
    const s = scoped();
    plannedFor(s, s.b.id, "beta:free");
    if (kind === "previous") s.remove(s.b.id);
    const target = kind === "first" ? { agent: "beta", sessionId: "new" } : toB2;
    s.beta.sessions.new = P1;
    const ordinary = await s.send(unassigned, target, "one checkout");
    assert.equal(ordinary.state, "queued", ordinary.reason);
    const key = target.sessionId;
    const adapter = s.beta;
    adapter.state.turn[key] = true;
    s.seen(adapter, ordinary.id!);
    await settleStarted(s.db, s.integrations);
    const verify = (folder: string) => ({ project: s.ids.P1, identity: folder, root: folder });
    const path = s.db.prepare("SELECT folder FROM team_prompt_handoffs WHERE session=?").get("beta:" + key)?.folder;
    assert.ok(typeof path === "string");
    assert.equal(checkoutHeld(s.db, s.b.id, "beta:free", path, verify), kind !== "same");
    assert.equal(checkoutHeld(s.db, s.b.id, "beta:free", P2, verify), false);
    const next = await s.send(A1, { agent: "beta", sessionId: "free" }, "task");
    assert.equal(next.state, kind === "same" ? "queued" : "denied", next.reason);
    assert.deepEqual(s.used(), kind === "same" ? [0, 2, 0] : [0, 0, 0]);
    s.db.close();
  }
});

test("workstream delivery permits return to its own pending run only if every outstanding item belongs to it", async () => {
  const s = scoped();
  const sent = await s.send(A1, toB2, "run B");
  assert.equal(sent.state, "queued");
  s.remove(s.b.id);
  s.db.prepare("INSERT INTO turn_records(session,started_at) VALUES('beta:b2',1)").run();
  assert.throws(() => s.restore(s.b), /Team session unavailable/);
  s.db.prepare("UPDATE turn_records SET ended_at=2,ended='finished',closed_by='log' WHERE session='beta:b2'").run();
  s.restore(s.b);
  assert.deepEqual(s.used(), [0, 1, 0]);
  s.db.close();
});

test("workstream delivery cannot restore a former leader over an intervening ordinary prompt", async () => {
  for (const resolution of ["observed", "confirmed", "retained"]) {
    const s = scoped();
    s.remove(s.b.id);
    const sent = await s.send(unassigned, toB2, "ordinary");
    assert.equal(sent.state, "queued");
    const restore = () => s.runs.chooseLeader(s.b.id, s.b.leader, s.runs.execution(s.ids.P1).targets.find((t) => t.scope === s.b.scope)!.epoch);
    const blocked = () => {
      assert.throws(restore, { code: "participant-unavailable" });
      assert.throws(() => s.restore(s.b), /Team session unavailable/);
      assert.equal(s.runs.run(s.b.id)!.leader, null);
    };
    blocked();
    s.beta.evidence.set(sent.id!, "unknown");
    s.messenger.follow();
    blocked();
    if (resolution === "observed") {
      s.seen(s.beta, sent.id!);
      blocked();
      await settleStarted(s.db, s.integrations);
    } else {
      if (resolution === "retained") {
        s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
        assert.equal(s.messenger.journal.get(sent.id!), undefined);
        blocked();
      }
      const [held] = s.runs.execution(s.ids.P1).unresolved!;
      assert.equal(held.run, null);
      await s.runs.resolveHandoff(s.ids.P1, held.id);
    }
    restore();
    assert.deepEqual(s.used(), [0, 0, 0]);
    s.db.close();
  }
});

test("workstream delivery blocks uncharged traffic in both directions while a former participant drains", async () => {
  const s = scoped();
  const toFree = { agent: "beta", sessionId: "free" };
  const queued = await s.send(A2, toA1, "earlier run");
  assert.equal(queued.state, "queued");
  s.runs.stop(s.a.id);
  assert.equal((await s.send(A1, toFree, "outgoing")).state, "denied");
  assert.equal((await s.send(unassigned, toA1, "incoming")).state, "denied");
  assert.equal((await s.send(unassigned, toFree, "unrelated")).state, "queued");
  assert.deepEqual(s.used(), [1, 0, 0]);
  s.alpha.evidence.set(queued.id!, { failed: "never submitted" });
  s.messenger.follow();
  assert.equal((await s.send(A1, toFree, "released sender")).state, "queued");
  assert.equal((await s.send(unassigned, toA1, "released recipient")).state, "queued");
  assert.deepEqual(s.used(), [0, 0, 0]);
});

test("workstream delivery retains an uncertain mixed debit in the receiving project after journal expiry", async () => {
  const s = scoped();
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(s.ids.P2, "alpha:a3", "leader-2")).designation;
  const legacy = s.runs.start(s.ids.P2, { goal: "Legacy", leader });
  s.projects.allow(s.ids.P1, s.ids.P2);
  s.projects.approvePair("alpha:a1", "beta:b1");
  const sent = await s.send(A1, toB1, "check later");
  assert.equal(sent.state, "queued");
  s.beta.evidence.set(sent.id!, "unknown");
  s.messenger.follow();
  s.runs.stop(legacy.id);
  s.messenger.retain(Date.now() + (s.policy.metadataRetentionDays + 1) * 86400000);
  assert.equal(deliveryDraining(s.db, "beta:b1"), true);
  const [held] = s.runs.execution(s.ids.P2).unresolved!;
  assert.equal(held.run, legacy.id);
  await assert.rejects(s.runs.resolveHandoff(s.ids.P1, held.id), { code: "stale" });
  await s.runs.resolveHandoff(s.ids.P2, held.id);
  assert.equal(deliveryDraining(s.db, "beta:b1"), false);
  assert.equal(s.runs.run(legacy.id)!.turnsUsed, 1);
  s.db.close();
});

test("workstream delivery into a single-mode project charges its sole run, preserving sender pause and generation", async () => {
  const s = scoped({ policy: { firstContactApproval: true } });
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(s.ids.P2, "alpha:a3", "leader-2")).designation;
  const legacy = s.runs.start(s.ids.P2, { goal: "Legacy", leader });
  s.projects.allow(s.ids.P1, s.ids.P2);
  s.projects.approvePair("alpha:a1", "beta:b1");
  const allowed = await s.send(A1, toB1, "legacy recipient");
  assert.equal(allowed.state, "queued", allowed.reason);
  s.seen(s.beta, allowed.id!);
  s.runs.pause(s.a.id);
  assert.equal((await s.send(A1, toB1, "paused sender")).state, "denied");
  s.runs.resume(s.a.id);
  s.runs.pause(legacy.id);
  assert.equal((await s.send(A1, toB1, "paused receiver")).state, "denied");
  s.runs.resume(legacy.id);
  const g = gate();
  s.beta.state.preparing = g.promise;
  const waiting = s.send(A1, toB1, "delayed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(s.runs.run(legacy.id)!.turnsUsed, 2);
  s.remove(s.a.id);
  s.restore(s.a);
  g.open();
  assert.equal((await waiting).state, "failed");
  assert.equal(s.runs.run(legacy.id)!.turnsUsed, 1);
  assert.deepEqual(s.used(), [0, 0, 0]);
  const next = gate();
  s.beta.state.preparing = next.promise;
  const stale = s.send(A1, toB1, "delayed again");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(s.runs.run(legacy.id)!.turnsUsed, 2);
  s.runs.stop(legacy.id);
  const replacement = s.runs.start(s.ids.P2, { goal: "Replacement", leader });
  next.open();
  assert.equal((await stale).state, "failed");
  assert.equal(s.runs.run(legacy.id)!.turnsUsed, 1);
  assert.equal(s.runs.run(replacement.id)!.turnsUsed, 0);
  s.projects.allow(s.ids.P2, s.ids.P1);
  s.projects.approvePair("beta:b1", "alpha:a1");
  const incoming = await s.send(who("beta", "b1", P2), toA1, "scoped recipient");
  assert.equal(incoming.state, "queued", incoming.reason);
  s.seen(s.alpha, incoming.id!);
  assert.deepEqual(s.used(), [1, 0, 0]);
  assert.equal(s.runs.run(replacement.id)!.turnsUsed, 0);
  s.runs.stop(replacement.id);
  assert.equal((await s.send(A1, toB1, "no legacy budget")).state, "denied");
});

test("workstream delivery keeps the single-mode end of a pull exchange through native fallback", async () => {
  const s = scoped();
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(s.ids.P2, "alpha:a3", "leader-2")).designation;
  const first = s.runs.start(s.ids.P2, { goal: "First", leader });
  s.projects.allow(s.ids.P1, s.ids.P2);
  s.projects.allow(s.ids.P2, s.ids.P1);
  s.beta.state.turn.b1 = true;
  const question = await s.send(who("beta", "b1", P2), toA1, "request", { replyDelivery: "pull" });
  assert.equal(question.state, "queued", question.reason);
  s.seen(s.alpha, question.id!);
  const reply = await s.send(A1, null, "answer", { replyTo: question.id! });
  assert.equal(reply.state, "retrievable", reply.reason);
  s.runs.stop(first.id);
  const second = s.runs.start(s.ids.P2, { goal: "Second", leader });
  s.beta.state.turn.b1 = false;
  assert.equal(await s.messenger.followPulls(), 0);
  assert.equal(s.beta.dispatched.length, 0);
  assert.equal(s.runs.run(first.id)!.turnsUsed, 0);
  assert.equal(s.runs.run(second.id)!.turnsUsed, 0);
  assert.deepEqual(s.used(), [1, 0, 0]);
  assert.equal((await s.send(A1, null, "late answer", { replyTo: question.id! })).state, "denied");
  s.db.close();
});

for (const change of ["replacement", "run appeared", "run ended", "eligibility", "same run", "pure single"] as const)
  test(`workstream delivery preserves a mixed-mode first contact decision: ${change}`, async () => {
    const opts = { policy: { firstContactApproval: true } };
    const s = change === "pure single" ? setup(opts) : scoped(opts);
    s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(s.ids.P2, "alpha:a3", "leader-2")).designation;
    const start = () => s.runs.start(s.ids.P2, { goal: "Single", leader });
    const old = change === "run appeared" ? null : start();
    s.projects.allow(s.ids.P1, s.ids.P2);
    const wait = gate();
    if (change === "eligibility") s.beta.state.gate = wait.promise;
    const sending = s.send(A1, toB1, "first contact");
    const held = change === "eligibility" ? undefined : await sending;
    if (held) assert.equal(held.state, "held", held.reason);
    if (old && change !== "same run") s.runs.stop(old.id);
    const current = change === "same run" ? old : change === "run ended" ? null : start();
    wait.open();
    const final = held ? await s.messenger.approve(held.id!) : await sending;
    const allowed = change === "same run" || change === "pure single";
    assert.equal(final.state, allowed ? "queued" : "denied", final.reason);
    assert.equal(s.projects.pairApproved("alpha:a1", "beta:b1"), allowed);
    assert.equal(s.beta.dispatched.length, Number(allowed));
    assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), Number(allowed));
    if (old && old !== current) assert.equal(s.runs.run(old.id)!.turnsUsed, 0);
    if (current) assert.equal(s.runs.run(current.id)!.turnsUsed, Number(allowed));
    if (held && !allowed) assert.equal(s.messenger.journal.get(held.id!)!.text, null);
    s.db.close();
  });

// ---- Team off changes nothing ----

/**
 * What `main` did with the script below before Team existed (commit 4a9d09b: its own src/, run with this file's
 * fake agents and the same sends). Written out, not computed: a change that both a Team-off and a Team-on messenger
 * share still shows against it.
 */
const BEFORE_TEAM = {
  out: [
    ["held", "This pair needs approval. The user is asked first."],
    ["queued", null],
    ["queued", null],
    ["failed", "no"],
    ["uncertain", "maybe"],
    ["denied", "That session isn't one this session can reach."],
    ["queued", null],
    ["queued", null],
    ["retrievable", null],
    1,
    ["held", "This pair needs approval. The user is asked first."],
    ["denied", "A message from this session to that one is already waiting for the user's approval."],
    ["denied", "A message from this session to that one is already waiting for the user's approval."],
  ],
  // from_agent, from_session, to_agent, to_session, state, reason, text cleared, no reply_to, no receipt
  journal: [
    ["alpha", "a2", "beta", "b2", "queued", null, 0, 1, 0],
    ["alpha", "a2", "beta", "b2", "queued", null, 0, 1, 0],
    ["alpha", "a2", "beta", "b2", "failed", "no", 0, 1, 1],
    ["alpha", "a2", "beta", "b2", "uncertain", "maybe", 0, 1, 1],
    ["alpha", "a2", "beta", "nobody", "denied", "That session isn't one this session can reach.", 1, 1, 1],
    [null, null, "beta", "b2", "queued", null, 0, 1, 0],
    ["alpha", "a2", "beta", "b2", "observed", null, 0, 1, 0],
    ["beta", "b2", "alpha", "a2", "queued", null, 0, 0, 0],
    ["alpha", "a1", "beta", "b2", "held", "This pair needs approval. The user is asked first.", 0, 1, 1],
    ["alpha", "a1", "beta", "b2", "denied", "A message from this session to that one is already waiting for the user's approval.", 1, 1, 1],
    ["alpha", "a1", "beta", "b2", "denied", "A message from this session to that one is already waiting for the user's approval.", 1, 1, 1],
  ],
  // Newest first.
  audit: [
    ["send", "denied", "pair-approval: A message from this session to that one is already waiting for the user's approval."],
    ["send", "denied", "pair-approval: A message from this session to that one is already waiting for the user's approval."],
    ["send", "held", "pair-approval: This pair needs approval. The user is asked first."],
    ["deliver", "accepted", "native fallback: the requester's turn is over"],
    ["send", "accepted", "explicit pair"],
    ["send", "accepted", "explicit pair"],
    ["send", "accepted", null],
    ["send", "denied", "recipient-visible: No such session."],
    ["send", "accepted", "explicit pair"],
    ["send", "accepted", "explicit pair"],
    ["send", "accepted", "explicit pair"],
    ["release", "accepted", "explicit pair"],
    ["approve-pair", "approved", null],
    ["send", "held", "pair-approval: This pair needs approval. The user is asked first."],
  ],
  events: [
    "held",
    "accepted",
    "queued",
    "accepted",
    "queued",
    "accepted",
    "failed",
    "accepted",
    "uncertain",
    "denied",
    "accepted",
    "queued",
    "accepted",
    "queued",
    "observed",
    "retrievable",
    "accepted",
    "queued",
    "held",
    "denied",
    "denied",
  ],
  handed: [1, 5],
  exchanges: [
    { budget: 6, used: 1, state: "open" },
    { budget: 6, used: 1, state: "open" },
    { budget: 6, used: 1, state: "open" },
    { budget: 6, used: 1, state: "open" },
    { budget: 6, used: 0, state: "open" },
    { budget: 6, used: 2, state: "open" },
  ],
};

test("with Team off, and with Team on and no run, every delivery is decided exactly as before Team", async () => {
  const script = async (kind: "no-team-limiter" | "off" | "on-no-run" | "run-ended") => {
    const s = setup({ team: kind !== "no-team-limiter", policy: { firstContactApproval: true } });
    if (kind === "on-no-run" || kind === "run-ended") {
      const { run } = await s.started(1);
      // Team on and no run: the one it had was stopped. Or Team turned off again, which ended it.
      if (kind === "on-no-run") s.runs.stop(run.id);
      else s.claims.setSettings(s.ids.P1, { team: "off" });
    }
    const out: unknown[] = [];
    const note = (r: { state: string; reason?: string }) => out.push([r.state, r.reason ?? null]);
    const held = await s.send(A2, toB2, "first contact");
    note(held);
    note(await s.messenger.approve(held.id!));
    note(await s.send(A2, toB2, "second"));
    s.beta.state.next = "refused";
    note(await s.send(A2, toB2, "refused by the client"));
    s.beta.state.next = "uncertain";
    note(await s.send(A2, toB2, "uncertain"));
    s.beta.state.next = "queued";
    note(await s.send(A2, { agent: "beta", sessionId: "nobody" }, "no such session"));
    note(await s.owner(toB2, "from the owner"));
    s.alpha.state.turn.a2 = true;
    const asked = await s.send(A2, toB2, "a question", { replyDelivery: "pull" });
    note(asked);
    s.seen(s.beta, asked.id!);
    const reply = await s.send(B2, null, "an answer", { replyTo: asked.id! });
    note(reply);
    s.alpha.state.turn.a2 = false;
    out.push(await s.messenger.followPulls());
    // A second pair, never approved: held once, then refused while that one waits.
    for (let i = 0; i < 3; i++) note(await s.send(A1, toB2, `burst ${i}`));
    const journal = (
      s.db
        .prepare(
          "SELECT from_agent, from_session, to_agent, to_session, state, reason, text IS NULL AS cleared, reply_to IS NULL AS root, receipt IS NULL AS unreceipted FROM agent_messages ORDER BY created_at, rowid",
        )
        .all() as Array<Record<string, unknown>>
    ).map((r) => Object.values(r).map((v) => (typeof v === "bigint" ? Number(v) : v)));
    return {
      out,
      journal,
      // Messaging's own audit entries: the settings and the designation the setup made are the claims' entries.
      audit: s.messenger.audit
        .recent(200)
        .filter((e) => !e.action.startsWith("work-"))
        .map((e) => [e.action, e.outcome, e.reason?.replace(/[0-9a-f-]{20,}/g, "<id>") ?? null]),
      events: s.events.map((e) => e.type),
      handed: [s.alpha.dispatched.length, s.beta.dispatched.length],
      turns: s.count("SELECT COUNT(*) AS n FROM team_turns"),
      exchanges: s.db
        .prepare("SELECT budget, used, state FROM agent_exchanges ORDER BY created_at, rowid")
        .all()
        .map((r) => ({ ...(r as object) })),
    };
  };
  // The script does reach each kind of decision: held, released, queued, observed, failed, uncertain, denied and waiting.
  assert.deepEqual([...new Set(BEFORE_TEAM.journal.map((r) => r[4]))].sort(), ["denied", "failed", "held", "observed", "queued", "uncertain"]);
  assert.ok(BEFORE_TEAM.out.some((o) => Array.isArray(o) && o[0] === "retrievable"));
  for (const kind of ["no-team-limiter", "off", "on-no-run", "run-ended"] as const) {
    const { turns, ...now } = await script(kind);
    assert.deepEqual(now, BEFORE_TEAM, kind);
    assert.equal(turns, 0, kind);
  }
});

// ---- a run's tasks ----

test("a run's task stays reserved for its named sessions at any revision while Team is on and the run hasn't ended; the engine acts on it only at the approved one", async () => {
  const s = setup();
  const { run } = await s.started();
  const make = (id: string, project = s.ids.P1) => s.ws.create([{ id, title: `Task ${id}`, objective: `Do ${id}.`, acceptance: [`${id} works`], project }])[0];
  const a = make("a");
  const b = make("b");
  make("elsewhere", s.ids.P2);
  make("plain");
  s.runs.recordTask(run.id, { task: "a", key: "first", revision: a.revision, agent: "beta:b2", reviewer: "alpha:a2" });
  s.runs.recordTask(run.id, { task: "b", key: "second", revision: b.revision, needsOwner: ["plan"] });
  // Storage: the run's own project, the task's current revision, one run per task, one key per run.
  assert.throws(() => s.runs.recordTask(run.id, { task: "elsewhere", key: "x", revision: 1 }), /run's own project/);
  assert.throws(() => s.runs.recordTask(run.id, { task: "plain", key: "x", revision: 7 }), /current revision/);
  assert.throws(() => s.runs.recordTask(run.id, { task: "plain", key: "first", revision: 1 }), /UNIQUE/);
  assert.throws(() => s.runs.recordTask(run.id, { task: "a", key: "again", revision: a.revision }), /UNIQUE|PRIMARY/);
  assert.throws(() => s.db.prepare("DELETE FROM team_run_tasks").run(), /kept/);
  assert.throws(() => s.db.prepare("UPDATE team_run_tasks SET run = 'other'").run(), /stays with its run/);

  assert.deepEqual(s.runs.tasks(run.id), [
    { run: run.id, task: "a", key: "first", revision: a.revision, agent: "beta:b2", reviewer: "alpha:a2", reviewCutoff: null, needsOwner: [] },
    { run: run.id, task: "b", key: "second", revision: b.revision, agent: null, reviewer: null, reviewCutoff: null, needsOwner: ["plan"] },
  ]);
  const asApproved = { run: s.runs.run(run.id), task: s.runs.tasks(run.id)[0], approved: true };
  assert.deepEqual([runTaskOf(s.db, "a"), approvedRunTaskOf(s.db, "a")], [asApproved, asApproved]);
  for (const none of ["plain", "nope", "elsewhere"]) assert.deepEqual([runTaskOf(s.db, none), approvedRunTaskOf(s.db, none)], [null, null], none);

  // An edit stops what the engine does for the task by itself until the owner approves it as it stands. It lifts no
  // restriction: the sessions the task is reserved for, and all else the run records of it, are answered as before.
  const edited = edit(s.ws, "a", { title: "Task a, edited" });
  assert.deepEqual(runTaskOf(s.db, "a"), { ...asApproved, approved: false });
  assert.deepEqual([runTaskOf(s.db, "a")!.task.agent, runTaskOf(s.db, "a")!.task.reviewer], ["beta:b2", "alpha:a2"]);
  assert.equal(approvedRunTaskOf(s.db, "a"), null);
  // The owner can name another session meanwhile, and the task is then reserved for that one. It approves nothing.
  s.runs.setAgent("a", "alpha:a2");
  s.runs.setReviewer("a", "beta:b2");
  assert.deepEqual([runTaskOf(s.db, "a")!.task.agent, runTaskOf(s.db, "a")!.task.reviewer, runTaskOf(s.db, "a")!.approved], ["alpha:a2", "beta:b2", false]);
  assert.equal(approvedRunTaskOf(s.db, "a"), null);
  assert.throws(() => s.db.prepare("UPDATE team_run_tasks SET revision = 99 WHERE task = 'a'").run(), /revision the task has now/);
  assert.equal(s.runs.approveTask("a", edited.revision).revision, edited.revision);
  assert.deepEqual([runTaskOf(s.db, "a")?.approved, approvedRunTaskOf(s.db, "a")?.task.revision], [true, edited.revision]);
  assert.equal(s.runs.approveTask("a", edited.revision).revision, edited.revision);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_run_events WHERE action = 'approve-task'"), 1);
  assert.equal(
    code(() => s.runs.approveTask("plain", 1)),
    "unknown",
  );
  // The mark that a task needs the owner isn't cleared by approving its text.
  const b2 = edit(s.ws, "b", { title: "Task b, edited" });
  assert.deepEqual(s.runs.approveTask("b", b2.revision).needsOwner, ["plan"]);

  // A paused run is still a run. An ended one is not: the rules of 12 December decide its tasks again.
  s.runs.pause(run.id);
  const third = edit(s.ws, "b", { title: "Task b, edited again" });
  assert.deepEqual([approvedRunTaskOf(s.db, "a")?.approved, runTaskOf(s.db, "b")?.approved, approvedRunTaskOf(s.db, "b")], [true, false, null]);
  s.claims.setSettings(s.ids.P1, { team: "off" });
  // Neither form answers now, for a task at its approved revision or not.
  for (const id of ["a", "b"]) assert.deepEqual([runTaskOf(s.db, id), approvedRunTaskOf(s.db, id)], [null, null], id);
  assert.ok(third.revision > b2.revision);
  assert.equal(
    code(() => s.runs.approveTask("a", edited.revision)),
    "run-ended",
  );
  assert.equal(s.runs.tasks(run.id).length, 2);
});

// ---- the review of 23 December (round 1) ----

test("a folder that stops answering can't let a delivery through uncounted, though messaging's guards still remember where it was", async () => {
  let failing = false;
  const s = setup({ lookupsFail: () => failing });
  const { run } = await s.started(5);
  // Messaging places b2 in project one, and remembers it for a few seconds.
  const first = await s.send(A2, toB2, "the folder answers");
  assert.equal(first.state, "queued");
  s.runs.pause(run.id);
  failing = true;
  assert.equal(s.projects.placeUncached(P1), null, "a fresh lookup finds nothing now");
  assert.equal(s.projects.place(P1)?.project?.id, s.ids.P1, "what the guards go by");
  const paused = await s.send(A2, toB2, "the folder stopped answering, the run is paused");
  assert.deepEqual([paused.state, paused.reason], ["denied", TEAM_REFUSALS.unplaced]);
  assert.equal(s.beta.dispatched.length, 1, "nothing was handed over");
  // Running again: it still can't be told which run counts it, so none does and it isn't sent.
  s.runs.resume(run.id);
  const unread = await s.send(A2, toB2, "the folder still doesn't answer, the run is running");
  assert.deepEqual([unread.state, unread.reason, s.beta.dispatched.length], ["denied", TEAM_REFUSALS.unplaced, 1]);
  assert.deepEqual([s.runs.run(run.id)!.turnsUsed, s.turns()], [1, { [first.id!]: "used" }]);
  failing = false;
  const counted = await s.send(A2, toB2, "the folder answers again");
  assert.deepEqual([counted.state, s.runs.run(run.id)!.turnsUsed], ["queued", 2]);
  // The waiting reply's native fallback is claimed under the same rule: paused, unread, then counted.
  s.alpha.state.turn.a1 = true;
  const request = await s.send(A1, toB2, "question", { replyDelivery: "pull" });
  s.seen(s.beta, request.id!);
  const reply = await s.send(B2, null, "answer", { replyTo: request.id! });
  assert.equal(reply.state, "retrievable");
  s.alpha.state.turn.a1 = false;
  s.runs.pause(run.id);
  assert.equal(await s.messenger.followPulls(), 0);
  s.runs.resume(run.id);
  failing = true;
  assert.equal(await s.messenger.followPulls(), 0);
  assert.deepEqual([s.messenger.journal.get(reply.id!)!.state, s.alpha.dispatched.length], ["retrievable", 0]);
  failing = false;
  assert.equal(await s.messenger.followPulls(), 1);
  assert.deepEqual([s.alpha.dispatched.length, s.runs.run(run.id)!.turnsUsed], [1, 4]);
});

test("a recipient whose project can't be told is refused for now while any run hasn't ended, and decided as before Team when none is open", async () => {
  const s = setup();
  const policy: MessagingPolicy = { ...DEFAULT_POLICY, enabled: true };
  let asked = 0;
  const at = (folder: string | null | undefined) => ({ where: () => (asked++, s.projects.whereNow(folder)) });
  const ask = (folder: string | null | undefined) => {
    const request = { messageId: "msg-unplaced", from: A3, to: toB1, ...at(folder), now: 5 };
    return [s.runs.limiter.reserve({ ...request, exchangeId: "x", policy, delivers: true }), s.runs.limiter.claim!(request)];
  };
  const fine = { ok: true };
  assert.deepEqual(ask(undefined), [fine, fine], "no run anywhere: nothing is decided differently");
  assert.equal(asked, 0, "nor is the project asked for");
  const { run } = await s.started(5);
  const unplaced = { ok: false, forNow: true, reason: TEAM_REFUSALS.unplaced };
  assert.deepEqual(ask(undefined), [unplaced, unplaced]);
  // Known to be in no project, or in a project without a run: not this run's delivery.
  assert.deepEqual(ask(null), [fine, fine]);
  assert.deepEqual(ask(P2), [fine, fine]);
  s.runs.pause(run.id);
  assert.deepEqual(ask(undefined), [unplaced, unplaced]);
  // The owner's own message is never held.
  assert.deepEqual(s.runs.limiter.claim!({ messageId: "msg-owner", from: { kind: "user" }, to: toB1, ...at(undefined), now: 5 }), fine);
  s.runs.stop(run.id);
  assert.deepEqual(ask(undefined), [fine, fine]);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), 0);

  // Through the messenger, a folder that never answered: messaging's own guards refuse it, and nothing is sent.
  let failing = false;
  const t = setup({ lookupsFail: () => failing });
  const second = await t.started(5);
  t.runs.pause(second.run.id);
  failing = true;
  const sent = await t.send(A2, toB2, "nobody can say where b2 is");
  assert.notEqual(sent.state, "queued");
  assert.deepEqual([t.beta.dispatched.length, t.turns()], [0, {}]);
});

test("a pause set while a delivery waits for its billing check stops it before the handoff, and gives the turn back", async () => {
  for (const pause of ["run", "all"] as const) {
    let wait: Promise<void> | null = null;
    let checks = 0;
    const s = setup({
      betaProof: async () => {
        checks++;
        if (wait) await wait;
        return { source: "subscription", paidFallback: false };
      },
    });
    const { run } = await s.started(5);
    const set = () => (pause === "run" ? s.runs.pause(run.id) : s.runs.pauseAll());
    const lift = () => (pause === "run" ? s.runs.resume(run.id) : s.runs.resumeAll());
    const reason = pause === "run" ? TEAM_REFUSALS.runPaused : TEAM_REFUSALS.pausedAll;
    const first = await s.send(A2, toB2, "checked, nothing paused");
    assert.deepEqual([first.state, checks, s.beta.dispatched.length], ["queued", 1, 1]);

    // Accepted, its turn reserved, past the messenger's own look, and waiting for the billing check.
    const g = gate();
    wait = g.promise;
    const sending = s.send(A2, toB2, "paused during the billing check");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(checks, 2);
    assert.deepEqual(Object.values(s.turns()).sort(), ["reserved", "used"]);
    set();
    g.open();
    wait = null;
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason], ["failed", reason]);
    assert.equal(s.beta.dispatched.length, 1, "never handed over");
    assert.equal(s.runs.run(run.id)!.turnsUsed, 1, "the turn was given back");
    assert.deepEqual(s.turns(), { [first.id!]: "used", [stopped.id!]: "returned" });
    lift();

    // A pause set once the delivery itself has been called changes nothing, behind the billing check too.
    s.beta.state.during = set;
    const through = await s.send(A2, toB2, "paused during the handoff");
    s.beta.state.during = null;
    assert.deepEqual([through.state, s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed], ["queued", 2, 2]);
    lift();
    // The owner's own message waits for the same check and is never stopped by a pause.
    const og = gate();
    wait = og.promise;
    const owned = s.owner(toB2, "from the owner, paused during the billing check");
    await new Promise((r) => setTimeout(r, 20));
    set();
    og.open();
    wait = null;
    assert.equal((await owned).state, "queued");
    assert.equal(s.runs.run(run.id)!.turnsUsed, 2);
  }
});

test("a run's task that left the run's project is not one of its tasks: it can't be approved back, and the Team rules don't apply to it", async () => {
  const s = setup();
  const { run } = await s.started();
  const [a, b] = s.ws.create(["a", "b"].map((id) => ({ id, title: id, objective: `Do ${id}.`, acceptance: ["works"], project: s.ids.P1 })));
  s.runs.recordTask(run.id, { task: "a", key: "first", revision: a.revision });
  s.runs.recordTask(run.id, { task: "b", key: "second", revision: b.revision });
  assert.ok(runTaskOf(s.db, "a"));

  // The owner transfers it to a project where Team is off.
  const moved = edit(s.ws, "a", { project: s.ids.P2 });
  assert.equal(moved.project, s.ids.P2);
  assert.deepEqual([runTaskOf(s.db, "a"), approvedRunTaskOf(s.db, "a")], [null, null], "no restriction follows it either");
  assert.equal(
    code(() => s.runs.approveTask("a", moved.revision)),
    "task-moved",
  );
  assert.equal(runTaskOf(s.db, "a"), null, "still decided by the rules of 12 December");
  assert.equal(s.runs.tasks(run.id)[0].revision, a.revision);
  // Storage refuses it as well, whoever writes; and with Team on in the other project it is still not this run's.
  assert.throws(() => s.db.prepare("UPDATE team_run_tasks SET revision = ? WHERE task = 'a'").run(moved.revision), /run's own project/);
  s.claims.setSettings(s.ids.P2, { mode: "ask", team: "ask" });
  assert.equal(
    code(() => s.runs.approveTask("a", moved.revision)),
    "task-moved",
  );
  // The read checks for itself: with storage's rule taken away and the link forced, it still answers null.
  s.db.exec("DROP TRIGGER team_run_tasks_approved");
  s.db.prepare("UPDATE team_run_tasks SET revision = ? WHERE task = 'a'").run(moved.revision);
  assert.deepEqual([runTaskOf(s.db, "a"), approvedRunTaskOf(s.db, "a")], [null, null]);
  assert.ok(approvedRunTaskOf(s.db, "b"), "the run's other task is untouched");

  // Done in the other project, it doesn't complete this run.
  edit(s.ws, "a", { status: "done", evidence: [{ label: "check", ref: "npm run check" }] });
  const done = edit(s.ws, "b", { status: "done", evidence: [{ label: "check", ref: "npm run check" }] });
  s.runs.approveTask("b", done.revision);
  assert.equal(s.runs.endIfComplete(run.id), false);
  assert.equal(s.runs.run(run.id)!.state, "running");
});

test("approving a run's task names the revision the owner reviewed, and an edit made since is not approved unseen", async () => {
  const s = setup();
  const { run } = await s.started();
  const [a] = s.ws.create([{ id: "a", title: "Task a", objective: "Do a.", acceptance: ["works"], project: s.ids.P1 }]);
  s.runs.recordTask(run.id, { task: "a", key: "first", revision: a.revision });
  const reviewed = edit(s.ws, "a", { title: "The edit the owner read" });
  const unseen = edit(s.ws, "a", { objective: "Something the owner never saw." });
  assert.equal(unseen.revision, reviewed.revision + 1);
  assert.equal(
    code(() => s.runs.approveTask("a", reviewed.revision)),
    "stale-revision",
  );
  for (const revision of [undefined, null, "3", 1.5, 0, a.revision])
    assert.ok(["invalid", "stale-revision"].includes(code(() => s.runs.approveTask("a", revision)) ?? ""), `revision ${String(revision)}`);
  assert.deepEqual([runTaskOf(s.db, "a")?.approved, approvedRunTaskOf(s.db, "a")], [false, null]);
  assert.deepEqual([s.runs.tasks(run.id)[0].revision, s.count("SELECT COUNT(*) AS n FROM team_run_events WHERE action = 'approve-task'")], [a.revision, 0]);
  // Naming what stands now approves it, once.
  assert.equal(s.runs.approveTask("a", unseen.revision).revision, unseen.revision);
  assert.equal(approvedRunTaskOf(s.db, "a")?.task.revision, unseen.revision);
  assert.deepEqual(s.runs.events(run.id).at(-1)!.detail, { task: "a", from: a.revision, to: unseen.revision });
});

// ---- the review of 23 December (round 2) ----

test("the last look decides by the run as it is now: one started, paused or replaced while a delivery waited is not bypassed", async () => {
  const included = { source: "subscription", paidFallback: false } as const;
  const rows = (s: ReturnType<typeof setup>, message: string) =>
    (s.db.prepare("SELECT run, state FROM team_turns WHERE message = ? ORDER BY reserved_at").all(message) as Array<{ run: string; state: string }>).map(
      (t) => [t.run, t.state],
    );
  /** A setup whose next billing check waits until the test lets it go; later checks don't wait. */
  const waiting = () => {
    let wait: Promise<void> | null = null;
    const s = setup({
      betaProof: async () => {
        const held = wait;
        wait = null;
        if (held) await held;
        return included;
      },
    });
    const hold = () => {
      const g = gate();
      wait = g.promise;
      return g.open;
    };
    return { s, hold };
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));

  // No run when the delivery was allowed. One is started and paused while it waits for billing: it is not handed over.
  {
    const { s, hold } = waiting();
    s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
    const open = hold();
    const sending = s.send(A2, toB2, "allowed before any run");
    await tick();
    assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), 0);
    const run = s.runs.start(s.ids.P1, { goal: "Ship it.", leader, turnLimit: 5 });
    s.runs.pause(run.id);
    open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason], ["failed", TEAM_REFUSALS.runPaused]);
    assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed], [0, 0]);
  }
  // Started and left running: the delivery is handed over, and counted against the run that exists now.
  {
    const { s, hold } = waiting();
    s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
    const open = hold();
    const sending = s.send(A2, toB2, "allowed before any run");
    await tick();
    const run = s.runs.start(s.ids.P1, { goal: "Ship it.", leader, turnLimit: 5 });
    open();
    const sent = await sending;
    assert.deepEqual([sent.state, s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed], ["queued", 1, 1]);
    assert.deepEqual(rows(s, sent.id!), [[run.id, "used"]]);
  }
  // The run it reserved from is replaced, and the successor's only turn is used while it waits: no second handoff.
  {
    const { s, hold } = waiting();
    const { run: first, leader } = await s.started(5);
    const open = hold();
    const sending = s.send(A2, toB2, "reserved a turn of the first run");
    await tick();
    assert.equal(s.runs.run(first.id)!.turnsUsed, 1);
    s.runs.stop(first.id);
    const second = s.runs.start(s.ids.P1, { goal: "Again.", leader, turnLimit: 1 });
    const only = await s.send(A2, toB2, "the successor's only turn");
    assert.deepEqual([only.state, s.runs.run(second.id)!.turnsUsed], ["queued", 1]);
    open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason], ["failed", TEAM_REFUSALS.turnLimit]);
    assert.equal(s.beta.dispatched.length, 1, "one handoff, for the one turn");
    assert.deepEqual([s.runs.run(first.id)!.turnsUsed, s.runs.run(second.id)!.turnsUsed], [0, 1]);
    assert.deepEqual(rows(s, stopped.id!), [[first.id, "returned"]]);
  }
  // Replaced by a run with room: it is handed over once, on a turn of the run that exists now.
  {
    const { s, hold } = waiting();
    const { run: first, leader } = await s.started(5);
    const open = hold();
    const sending = s.send(A2, toB2, "reserved a turn of the first run");
    await tick();
    s.runs.stop(first.id);
    const second = s.runs.start(s.ids.P1, { goal: "Again.", leader, turnLimit: 2 });
    open();
    const sent = await sending;
    assert.deepEqual([sent.state, s.beta.dispatched.length, s.runs.run(second.id)!.turnsUsed], ["queued", 1, 1]);
    assert.deepEqual(rows(s, sent.id!), [
      [first.id, "used"],
      [second.id, "used"],
    ]);
  }
  // Without any billing wait: a run started and paused between the decision and the handoff.
  {
    const s = setup();
    s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
    let run: { id: string } | undefined;
    s.messenger.on("message", (e: MessageEvent) => {
      if (e.type !== "accepted" || run) return;
      run = s.runs.start(s.ids.P1, { goal: "Ship it.", leader, turnLimit: 5 });
      s.runs.pause(run.id);
    });
    const stopped = await s.send(A2, toB2, "allowed before any run");
    assert.deepEqual([stopped.state, stopped.reason, s.beta.dispatched.length], ["failed", TEAM_REFUSALS.runPaused, 0]);
    // The owner's own message is not held by the run that appeared.
    assert.equal((await s.owner(toB2, "from the owner")).state, "queued");
    assert.equal(s.runs.run(run!.id)!.turnsUsed, 0);
  }
});

test("a pause during a paid delivery's billing check reserves no money: nothing is left reserved, and the next delivery goes", async () => {
  const cancelled: string[] = [];
  const meter: Meter = {
    sources: ["credits"],
    guaranteed: ["credits"],
    read: async (id) => ({ id, source: "credits", currency: "USD", kind: "estimate", cents: 0, at: Date.now() }),
    cancel: async (id) => void cancelled.push(id),
  };
  let wait: Promise<void> | null = null;
  const s = setup({
    betaMeter: meter,
    betaProof: async () => {
      const held = wait;
      wait = null;
      if (held) await held;
      return { source: "credits", currency: "USD", enforcedMaximumCents: 60 };
    },
  });
  const view = () => s.billing.view(s.integrations.all());
  const beta = () => view().providers.find((p) => p.id === "beta")!;
  const strict = { mode: "strict", monthlyCents: 100, taskCents: 60, stopPercent: 80, sources: ["credits"] } as const;
  assert.equal(s.billing.change({ kind: "user" }, { revision: view().revision, rule: strict, provider: "beta" }, s.integrations.all()), undefined);
  const { run } = await s.started(5);
  for (const pause of ["run", "all"] as const) {
    const g = gate();
    wait = g.promise;
    const sending = s.send(A2, toB2, "paused during the billing check");
    await new Promise((r) => setTimeout(r, 20));
    if (pause === "run") s.runs.pause(run.id);
    else s.runs.pauseAll();
    g.open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason], ["failed", pause === "run" ? TEAM_REFUSALS.runPaused : TEAM_REFUSALS.pausedAll]);
    assert.deepEqual([s.beta.dispatched.length, beta().reserved, cancelled.length], [0, 0, 0], "no handoff, nothing reserved, nothing to cancel");
    assert.equal(s.count("SELECT COUNT(*) AS n FROM billing_tasks"), 0);
    if (pause === "run") s.runs.resume(run.id);
    else s.runs.resumeAll();
  }
  // The budget is whole: the next delivery reserves its 60 cents and is handed over.
  const next = await s.send(A2, toB2, "after resuming");
  assert.deepEqual([next.state, s.beta.dispatched.length, beta().reserved, s.runs.run(run.id)!.turnsUsed], ["queued", 1, 60, 1]);
});

// ---- the review of 23 December (round 3) ----

test("the last look places the recipient again: a project unregistered during the billing wait can't carry a delivery past its parent's run", async () => {
  const included = { source: "subscription", paidFallback: false } as const;
  for (const parent of ["paused", "running"] as const) {
    let wait: Promise<void> | null = null;
    const s = setup({
      betaProof: async () => {
        const held = wait;
        wait = null;
        if (held) await held;
        return included;
      },
    });
    // A project nested in project one, with a session of each agent in it.
    const nested = folder(join("project-one", `nested-${parent}`));
    assert.ok(s.projects.register(nested).ok);
    s.alpha.sessions.a9 = nested;
    s.beta.sessions.b9 = nested;
    const A9 = who("alpha", "a9", nested);
    const toB9 = { agent: "beta", sessionId: "b9" };
    // Team is on in project one only, with a run.
    const { run } = await s.started(5);
    if (parent === "paused") s.runs.pause(run.id);
    // Allowed inside the nested project, which has no run: nothing is reserved.
    const g = gate();
    wait = g.promise;
    const sending = s.send(A9, toB9, "allowed in the nested project");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), 0);
    // While it waits for billing the owner unregisters the nested project: its sessions are in project one now.
    assert.equal(s.projects.unregister(nested), true);
    assert.equal(s.projects.placeUncached(nested)?.project?.id, s.ids.P1);
    g.open();
    const result = await sending;
    // It was allowed in another project than the one they are in now, so it isn't sent, and uses no turn.
    assert.deepEqual([result.state, result.reason], ["failed", TEAM_REFUSALS.recipientMoved]);
    assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed, s.turns()], [0, 0, {}]);
    // One sent now is decided by the run.
    const fresh = await s.send(A9, toB9, "sent after the move");
    if (parent === "paused") assert.deepEqual([fresh.state, fresh.reason], ["denied", TEAM_REFUSALS.runPaused]);
    else assert.deepEqual([fresh.state, s.runs.run(run.id)!.turnsUsed, s.turns()], ["queued", 1, { [fresh.id!]: "used" }]);
  }

  // A folder that stops answering during the wait: where the recipient is can't be told, though messaging still
  // remembers it, so the message is not handed over, and the turn its decision reserved is given back.
  let wait: Promise<void> | null = null;
  let failing = false;
  const s = setup({
    lookupsFail: () => failing,
    betaProof: async () => {
      const held = wait;
      wait = null;
      if (held) await held;
      return included;
    },
  });
  const { run } = await s.started(5);
  const g = gate();
  wait = g.promise;
  const sending = s.send(A2, toB2, "the folder answers at the decision");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  failing = true;
  assert.equal(s.projects.place(P1)?.project?.id, s.ids.P1);
  g.open();
  const stopped = await sending;
  assert.deepEqual([stopped.state, stopped.reason], ["failed", TEAM_REFUSALS.unplaced]);
  assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed, s.turns()], [0, 0, { [stopped.id!]: "returned" }]);
});

test("the last look reads the folder the recipient works in now: a session that moved during the billing wait is held by the run where it is", async () => {
  const included = { source: "subscription", paidFallback: false } as const;
  for (const moved of ["paused run", "no run", "unknown", "unknown, and the run is new"] as const) {
    let wait: Promise<void> | null = null;
    const s = setup({
      betaProof: async () => {
        const held = wait;
        wait = null;
        if (held) await held;
        return included;
      },
    });
    // A source that can say without waiting where a session works now (Claude Code's registry, Codex's ledger row).
    let gone = false;
    s.beta.integration.sessions!.folderNow = (id) => (gone ? undefined : (s.beta.sessions[id] ?? null));
    const { run, leader } = await s.started(5);
    // Then nothing was ever counted for its folder: only the folder as it was listed says where it may be.
    if (moved === "unknown, and the run is new") s.runs.stop(run.id);
    const g = gate();
    wait = g.promise;
    if (moved === "paused run") {
      // Allowed in project two, which has no run; the session is in project one, whose run is paused, when it would go.
      s.runs.pause(run.id);
      const sending = s.send(A3, toB1, "to project two");
      await new Promise((r) => setTimeout(r, 20));
      s.beta.sessions.b1 = P1;
      g.open();
      const stopped = await sending;
      assert.deepEqual([stopped.state, stopped.reason], ["failed", TEAM_REFUSALS.recipientMoved]);
      assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed], [0, 0]);
    } else {
      const sending = s.send(A2, toB2, "to project one");
      await new Promise((r) => setTimeout(r, 20));
      if (moved === "no run") {
        s.beta.sessions.b2 = P2;
        s.runs.pause(run.id); // the run it left: no longer this delivery's
      } else gone = true;
      if (moved === "unknown, and the run is new") {
        assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), 0);
        s.runs.start(s.ids.P1, { goal: "Started while it waits.", leader, turnLimit: 5 });
      }
      g.open();
      const result = await sending;
      if (moved === "no run") assert.deepEqual([result.state, s.beta.dispatched.length], ["queued", 1]);
      else assert.deepEqual([result.state, result.reason, s.beta.dispatched.length], ["failed", TEAM_REFUSALS.unplaced, 0]);
    }
  }
});

test("a message that waited for the look at its recipient's folder asks again who may write to whom: refused then, nothing is sent and the turn is given back", async () => {
  const included = { source: "subscription", paidFallback: false } as const;
  type S = ReturnType<typeof setup>;
  const session = (agent: string, sessionId: string) => ({ kind: "session", agent, sessionId }) as const;
  const elsewhere = folder("project-elsewhere");
  /** What changes while the message waits, and what its sender is told. */
  const acts: Record<string, [(s: S, policy: MessagingPolicy) => void, RegExp?]> = {
    nothing: [() => {}],
    "the recipient's access": [(s) => s.access.revoke(session("beta", "b2")), /isn't one this session can reach/],
    "its integration's access": [(s) => s.access.revoke({ kind: "integration", integration: "beta" }), /isn't one this session can reach/],
    "the sender's access": [(s) => s.access.revoke(session("alpha", "a3")), /revoked/],
    "its own integration's access": [(s) => s.access.revoke({ kind: "integration", integration: "alpha" }), /revoked/],
    "the direction between the projects": [(s) => s.projects.removeDirection(s.ids.P2, s.ids.P1), /isn't one this session can reach/],
    "the pair's approval": [(s) => s.projects.revokePair("alpha:a3", "beta:b2"), /needs approval/],
    "the switch": [(_s, policy) => (policy.enabled = false), /turned off/],
    "the exchange": [(s) => s.messenger.stopExchange(s.messenger.journal.recent()[0].exchangeId), /stopped this exchange/],
    "the run": [(s) => s.runs.pauseAll(), new RegExp(TEAM_REFUSALS.pausedAll.slice(0, 20))],
    "the recipient's project": [(s) => (s.beta.sessions.b2 = elsewhere), /isn't one this session can reach/],
    "the sender's project": [(s) => (s.alpha.sessions.a3 = elsewhere), /isn't one this session can reach/],
    "where the recipient is, which can't be told any more": [
      (s) => (s.beta.integration.sessions!.folderNow = () => undefined),
      /isn't one this session can reach/,
    ],
    // It has ended, or its client doesn't say: it keeps the folder the message was allowed from.
    "where the sender is, which can't be told any more": [(s) => (s.alpha.integration.sessions!.folderNow = () => undefined)],
  };
  for (const client of ["at once", "after a wait of its own"])
    for (const [what, [act, told]] of Object.entries(acts)) {
      const policy: Partial<MessagingPolicy> = { firstContactApproval: true };
      const s = setup({ policy, betaProof: () => included });
      const { run } = await s.started(5);
      s.projects.allow(s.ids.P2, s.ids.P1);
      s.projects.approvePair("alpha:a3", "beta:b2");
      s.projects.register(elsewhere);
      for (const agent of [s.alpha, s.beta]) agent.integration.sessions!.folderNow = (id) => agent.sessions[id] ?? null;
      const [look, own] = [gate(), gate()];
      s.integrations.beforeHandoff = () => look.promise;
      if (client !== "at once") s.beta.state.preparing = own.promise;
      const sending = s.send(A3, toB2, "while its folder is looked at");
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
      if (client !== "at once") {
        look.open();
        await new Promise((r) => setTimeout(r, 10));
      }
      act(s, s.policy);
      look.open();
      own.open();
      const sent = await sending;
      const label = `${what}, ${client}`;
      if (!told) assert.deepEqual([sent.state, s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed], ["queued", 1, 1], label);
      else {
        assert.equal(sent.state, "failed", label);
        assert.match(sent.reason!, told, label);
        assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed, s.turns()], [0, 0, { [sent.id!]: "returned" }], label);
      }
    }
});

test("a reply that waited for get_replies is asked again after the look at its requester's folder what its claim was asked, and no more", async () => {
  const elsewhere = folder("project-elsewhere");
  const unanswerable = /^Replies between these projects aren't allowed\.$/;
  const acts: Record<string, [(s: ReturnType<typeof setup>) => void, RegExp?]> = {
    nothing: [() => {}],
    // The claim doesn't ask whether an answer to the reply could come back, so neither does the last look.
    "its sender can take no message any more": [(s) => (s.alpha.integration.delivery!.availability = () => ({ ok: false, reason: "Closed." }))],
    "the direction between the projects": [(s) => s.projects.removeDirection(s.ids.P2, s.ids.P1), unanswerable],
    "the requester's project": [(s) => (s.beta.sessions.b1 = elsewhere), unanswerable],
    "its sender's project": [(s) => (s.alpha.sessions.a1 = elsewhere), unanswerable],
    "the requester's access": [(s) => s.access.revoke({ kind: "session", agent: "beta", sessionId: "b1" }), /isn't one this session can reach/],
  };
  for (const [what, [act, told]] of Object.entries(acts)) {
    const s = setup();
    s.projects.allow(s.ids.P2, s.ids.P1);
    s.projects.register(elsewhere);
    for (const agent of [s.alpha, s.beta]) agent.integration.sessions!.folderNow = (id) => agent.sessions[id] ?? null;
    const request = await s.send(who("beta", "b1", P2), toA1, "question", { replyDelivery: "pull" });
    s.seen(s.alpha, request.id!);
    s.beta.state.turn.b1 = true;
    const answer = { from: A1, presenter: "alpha:a1", idempotencyKey: `answer ${what}`, text: "answer", replyTo: request.id!, requireReply: true };
    const reply = await s.messenger.send(answer);
    assert.equal(reply.state, "retrievable", what);
    s.beta.state.turn.b1 = false;
    const look = gate();
    Object.assign(s.beta.state, { preparing: look.promise, looked: true });
    const passing = s.messenger.followPulls();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(s.messenger.journal.get(reply.id!)!.state, "accepted", what);
    act(s);
    look.open();
    await passing;
    const { state, reason } = s.messenger.journal.get(reply.id!)!;
    assert.deepEqual([state, s.beta.dispatched.length], told ? ["failed", 0] : ["queued", 1], what);
    if (told) assert.match(reason!, told, what);
  }
});

test("the engine's last look goes to the client's own handoff: a pause during a client's own preparation is honoured", async () => {
  for (const pause of ["run", "all"] as const) {
    const s = setup();
    const { run } = await s.started(5);
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(A2, toB2, "paused while the client prepares");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
    if (pause === "run") s.runs.pause(run.id);
    else s.runs.pauseAll();
    g.open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason], ["failed", pause === "run" ? TEAM_REFUSALS.runPaused : TEAM_REFUSALS.pausedAll]);
    assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed], [0, 0]);
  }
});

/** A Codex that has started and answers `initialize` only once the test says so (`go` exists). `asked`: every method it was asked. */
function heldCodex(name: string) {
  const dir = folder(name);
  const [methods, go] = [join(dir, "methods.txt"), join(dir, "go")];
  const fake = join(dir, "fake-codex.mjs");
  // An app-server that answers `initialize` only once the test says so, and writes down every method it is asked.
  writeFileSync(
    fake,
    `import { appendFileSync, existsSync } from "node:fs";
let buf = "";
const answer = (m, result) => process.stdout.write(JSON.stringify({ id: m.id, result }) + "\\n");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    appendFileSync(${JSON.stringify(methods)}, m.method + "\\n");
    if (m.method === "initialize") {
      const wait = setInterval(() => { if (existsSync(${JSON.stringify(go)})) { clearInterval(wait); answer(m, {}); } }, 5);
    } else if (m.method === "thread/queue/add")
      answer(m, { queuedSubmission: { id: "q1", threadId: m.params.threadId, clientUserMessageId: m.params.clientUserMessageId } });
  }
});`,
  );
  const asked = () => (existsSync(methods) ? readFileSync(methods, "utf8").trim().split("\n") : []);
  // The delivery observes the child's exit or spawn error. Stop polling if it settles before the marker,
  // and always release a waiting child, even if a check throws or the marker never comes.
  async function duringStart<T extends { state: string; reason?: string }>(sending: Promise<T>, check: () => void, timeoutMs = 10_000) {
    let ended: Error | undefined;
    sending.then(
      (result) => {
        ended = new Error(`${name} ended before initialize: ${result.reason ?? result.state}`);
      },
      (error) => {
        ended = error instanceof Error ? error : new Error(String(error));
      },
    );
    const deadline = performance.now() + timeoutMs;
    try {
      while (performance.now() < deadline) {
        if (ended) throw ended;
        if (asked().includes("initialize")) {
          check();
          return sending;
        }
        await new Promise((done) => setTimeout(done, 10));
      }
      throw new Error(`${name} timed out waiting for initialize after ${timeoutMs} ms. Methods: ${asked().join(", ")}`);
    } finally {
      writeFileSync(go, "");
    }
  }
  return { command: [process.execPath, fake], duringStart, asked };
}

test("Codex fixture stops on early exit and releases a pending start on timeout or a failed check", async () => {
  const s = setup();
  for (const mode of ["exit", "timeout", "check"] as const) {
    const { command, duringStart, asked } = heldCodex(`codex-${mode}`);
    if (mode === "exit") writeFileSync(command[1], "process.exit(17);");
    const delivery = codexDelivery(s.db, { enqueue: (thread, text, _command, _wake, opts) => codexEnqueue(thread, text, command, undefined, opts) });
    const sending = delivery.dispatch("01a225f8-4741-7b73-8ac1-9409658f1793", { id: "m-1", text: "x" }, { mayWake: false, lastLook: () => "Stop." });
    const check = () => assert.fail("synthetic failure at the marker");
    if (mode === "exit") {
      await assert.rejects(duringStart(sending, check), /ended before initialize: Codex could not initialize its queue/);
      assert.deepEqual(asked(), []);
    } else {
      if (mode === "timeout") await assert.rejects(duringStart(sending, check, 0), /timed out waiting for initialize/);
      else await assert.rejects(duringStart(sending, check), /synthetic failure at the marker/);
      assert.deepEqual(await sending, { state: "refused", reason: "Stop." });
      assert.ok(asked().includes("initialize"));
    }
  }
  s.db.close();
});

test("Codex: a pause while its app-server starts is honoured: nothing is queued in the thread, and the turn is given back", async () => {
  const THREAD = "01a225f8-4741-7b73-8ac1-9409658f1793";
  for (const pause of ["none", "run", "all"] as const) {
    const { command, duringStart, asked } = heldCodex(`codex-${pause}`);
    const s = setup();
    s.beta.sessions[THREAD] = P1;
    s.beta.integration.delivery = {
      ...codexDelivery(s.db, {
        threadOpen: () => true,
        canSend: () => true,
        enqueue: (thread, text, _command, _wake, opts) => codexEnqueue(thread, text, command, () => assert.fail("never wakes"), opts),
      }),
      availability: () => ({ ok: true, needsWake: false }),
    };
    const { run } = await s.started(5);
    const sending = s.send(A2, { agent: "beta", sessionId: THREAD }, "for the Codex thread");
    const result = await duringStart(sending, () => {
      assert.deepEqual([asked(), s.runs.run(run.id)!.turnsUsed], [["initialize"], 1], "Codex is starting; the turn is reserved");
      if (pause === "run") s.runs.pause(run.id);
      if (pause === "all") s.runs.pauseAll();
    });
    if (pause === "none") {
      assert.deepEqual([result.state, asked()], ["queued", ["initialize", "initialized", "thread/queue/add"]]);
      assert.deepEqual([s.runs.run(run.id)!.turnsUsed, s.turns()], [1, { [result.id!]: "used" }]);
    } else {
      assert.deepEqual([result.state, result.reason], ["failed", pause === "run" ? TEAM_REFUSALS.runPaused : TEAM_REFUSALS.pausedAll]);
      assert.ok(!asked().includes("thread/queue/add"), asked().join());
      assert.deepEqual([s.runs.run(run.id)!.turnsUsed, s.turns()], [0, { [result.id!]: "returned" }]);
    }
  }
});

test("Codex: what the last look goes by is read again once Codex has started, right before it", async () => {
  const s = setup();
  const said: string[] = [];
  const { command, duringStart, asked } = heldCodex("codex-reads");
  const delivery = codexDelivery(s.db, { enqueue: (thread, text, _command, _wake, opts) => codexEnqueue(thread, text, command, undefined, opts) });
  const sending = delivery.dispatch(
    "01a225f8-4741-7b73-8ac1-9409658f1793",
    { id: "m-1", text: "x" },
    {
      mayWake: false,
      beforeLook: async () => {
        await new Promise((done) => setTimeout(done, 5));
        said.push(`read after ${asked().at(-1)}`);
      },
      lastLook: () => (said.push("last look"), "Not now."),
    },
  );
  assert.deepEqual(await duringStart(sending, () => assert.deepEqual(said, [])), { state: "refused", reason: "Not now." });
  assert.deepEqual([said.length, said[1], asked().includes("thread/queue/add")], [2, "last look", false]);
  assert.match(said[0]!, /^read after initialized?$/);
});

test("Codex: a refusal by the last look is a refusal whatever its words, never an uncertain handoff", async () => {
  const s = setup();
  const delivery = codexDelivery(s.db, {
    enqueue: async (_thread, _text, _command, _wake, opts) => ({ error: opts!.lastLook!()! }),
  });
  const reason = "It's unclear where that session is; its folder didn't answer.";
  assert.deepEqual(await delivery.dispatch("t", { id: "m-1", text: "x" }, { mayWake: false, lastLook: () => reason }), { state: "refused", reason });
});

test("Claude Code and DeepSeek Harness: the prompt is left for the session before the delivery waits for anything", async () => {
  // Both use the plugin channel. A delivery that waits for nothing before its handoff needs no look of its own: the
  // engine asks right before calling it. This holds that it stays so.
  const dir = folder("channel");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions", "c1.json"), JSON.stringify({ at: Date.now() }));
  const delivery = channelDelivery(new ClaudeChannel(dir), "Claude Code");
  const handing = delivery.dispatch("c1", { id: "m-0123456789ab", text: "hello" }, { mayWake: false });
  assert.deepEqual(readdirSync(join(dir, "prompts", "c1")), ["m-0123456789ab.json"], "left in the call itself");
  assert.equal((await handing).state, "queued");
});

test("a delivery its client definitely refuses after taking it gives the turn back; the run's allowance is not spent on it", async () => {
  const s = setup();
  const { run } = await s.started(1);
  const taken = await s.send(A2, toB2, "taken, then refused by the client");
  assert.deepEqual([taken.state, s.runs.run(run.id)!.turnsUsed, s.turns()], ["queued", 1, { [taken.id!]: "used" }]);
  assert.equal((await s.send(A2, toB2, "past the limit")).reason, TEAM_REFUSALS.turnLimit);
  // The recipient's client says it never ran it (Claude Code refuses a prompt that expired before it was submitted).
  s.beta.evidence.set(taken.id!, { failed: "expired" });
  assert.equal(s.messenger.follow(), 1);
  const row = s.messenger.journal.get(taken.id!)!;
  assert.deepEqual([row.state, row.reason], ["failed", "expired"]);
  assert.deepEqual([s.runs.run(run.id)!.turnsUsed, s.turns()], [0, { [taken.id!]: "returned" }]);
  // Said again, by the follower, the limiter's own interface or housekeeping: nothing more is given back.
  s.messenger.follow();
  s.runs.limiter.settled!(taken.id!, "refused", 9);
  assert.equal(s.runs.reconcile(), 0);
  assert.equal(s.runs.run(run.id)!.turnsUsed, 0);
  // The run's one turn is there for the next delivery.
  const next = await s.send(A2, toB2, "the turn that was given back");
  assert.deepEqual([next.state, s.runs.run(run.id)!.turnsUsed], ["queued", 1]);
  // Seen by the recipient: used for good.
  s.seen(s.beta, next.id!);
  assert.deepEqual([s.runs.run(run.id)!.turnsUsed, s.turns()[next.id!]], [1, "used"]);

  // An uncertain handoff keeps its turn, for good. The journal takes in the client's refusal afterwards, so nothing
  // counts on the message any more, and the limiter isn't told of it.
  s.runs.setLimit(run.id, 3);
  s.beta.state.next = "uncertain";
  const unsure = await s.send(A2, toB2, "may have arrived");
  s.beta.state.next = "queued";
  s.beta.evidence.set(unsure.id!, { failed: "expired" });
  s.messenger.follow();
  assert.deepEqual([s.messenger.journal.get(unsure.id!)!.state, s.runs.run(run.id)!.turnsUsed, s.turns()[unsure.id!]], ["failed", 2, "uncertain"]);
  s.messenger.follow();
  assert.equal(s.runs.reconcile(), 0);
  assert.deepEqual([s.runs.run(run.id)!.turnsUsed, s.turns()[unsure.id!]], [2, "uncertain"]);

  // An engine that stopped mid-handoff: after the restart the client's refusal is as definite, and gives the turn back.
  s.beta.integration.delivery!.dispatch = () => new Promise(() => {});
  void s.send(A2, toB2, "in flight when the engine stopped");
  await new Promise((r) => setTimeout(r, 20));
  const flying = Object.entries(s.turns()).find(([, state]) => state === "reserved")![0];
  assert.equal(s.runs.run(run.id)!.turnsUsed, 3);
  s.beta.evidence.set(flying, { failed: "expired" });
  const restarted = new TeamRuns(s.db, { settings: (p) => s.claims.settings(p) });
  const messenger = new Messenger(s.db, s.integrations, {
    projects: s.projects,
    access: s.access,
    policy: () => ({ ...DEFAULT_POLICY, enabled: true, firstContactApproval: false }),
    limiters: (ledger, exchanges) => [exchangeBudget(exchanges), sessionRate(ledger), restarted.limiter],
  });
  assert.equal(messenger.follow(), 1);
  assert.deepEqual([messenger.journal.get(flying)!.state, restarted.run(run.id)!.turnsUsed, s.turns()[flying]], ["failed", 2, "returned"]);
  assert.equal(restarted.reconcile(), 0);
});

// ---- the review of 23 December (round 5): "couldn't be read" is never "no project" ----

/** Holds a file open the way another program does on Windows, so that nobody else can read it, until released. */
const locked = (file: string) => {
  const fd = openSync(file, constants.O_RDONLY | EXCLUSIVE_OPEN);
  const release = () => {
    if (holding.delete(release)) closeSync(fd);
  };
  holding.add(release);
  return release;
};

/** A repository, by what git itself needs of one, and a working tree linked to it, as `git worktree add` leaves it. */
function worktree(repo: string, at: string, name: string) {
  for (const part of ["objects", "refs"]) folder(join(repo, ".git", part));
  writeFileSync(join(root, repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  const own = folder(join(repo, ".git", "worktrees", name));
  const linked = folder(at);
  writeFileSync(join(own, "commondir"), "../..\n");
  writeFileSync(join(own, "gitdir"), `${join(linked, ".git")}\n`);
  writeFileSync(join(linked, ".git"), `gitdir: ${own}\n`);
  return { folder: linked, pointer: join(linked, ".git"), commondir: join(own, "commondir"), gitdir: join(own, "gitdir") };
}

/**
 * A repository with two linked worktrees: w1 on its own, and w2 inside a registered folder. Read wrongly, w1 is in no
 * project (or is one of its own), and w2 is in the folder around it. alpha has r1 in the repository and e1 in that
 * folder; beta has w1 and w2.
 */
let linkedRepos = 0;
function linkedRepo(opts: Parameters<typeof setup>[0] = {}) {
  const at = `linked-${++linkedRepos}`;
  const [repo, around] = [folder(join(at, "repo")), folder(join(at, "around"))];
  const w1 = worktree(join(at, "repo"), join(at, "alone"), "w1");
  const w2 = worktree(join(at, "repo"), join(at, "around", "nested"), "w2");
  const s = setup(opts);
  assert.ok(s.projects.register(around).ok);
  Object.assign(s.alpha.sessions, { r1: repo, e1: around });
  Object.assign(s.beta.sessions, { w1: w1.folder, w2: w2.folder });
  const project = s.projects.placeUncached(repo)!.project!.id;
  for (const w of [w1, w2]) assert.equal(s.projects.placeUncached(w.folder)?.project?.id, project);
  return {
    ...s,
    project,
    w1,
    w2,
    R1: who("alpha", "r1", repo),
    E1: who("alpha", "e1", around),
    toW1: { agent: "beta", sessionId: "w1" },
    toW2: { agent: "beta", sessionId: "w2" },
    /** Drops messaging's short memory of placements, as any change of the registered projects does. */
    forget: () => assert.ok(s.projects.register(P1).ok),
    /** Team on in the repository, r1 its leader, and a run. */
    async startedHere(turnLimit = 5) {
      s.claims.setSettings(project, { mode: "ask", team: "ask" });
      const leader = (await s.claims.designate(project, "alpha:r1", "leader-2")).designation;
      return s.runs.start(project, { goal: "Ship the linked work.", leader, turnLimit });
    },
  };
}

test("a worktree whose git files can't be read while its client starts is never handed a message past its repository's run", async () => {
  for (const which of ["pointer", "commondir"] as const)
    for (const state of ["paused", "running"] as const) {
      const s = linkedRepo();
      const run = await s.startedHere();
      const said = `${which}, ${state}`;
      const g = gate();
      s.beta.state.preparing = g.promise;
      const sending = s.send(s.R1, s.toW1, "allowed while everything could be read");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(s.runs.run(run.id)!.turnsUsed, 1, said);
      if (state === "paused") s.runs.pause(run.id);
      const release = locked(s.w1[which]);
      try {
        g.open();
        const stopped = await sending;
        assert.deepEqual([stopped.state, stopped.reason], ["failed", TEAM_REFUSALS.unplaced], said);
      } finally {
        release();
      }
      assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed, Object.values(s.turns())], [0, 0, ["returned"]], said);
      // Read again, the run decides as ever.
      s.beta.state.preparing = null;
      const next = await s.send(s.R1, s.toW1, "the files answer again");
      if (state === "paused") assert.deepEqual([next.state, next.reason], ["denied", TEAM_REFUSALS.runPaused], said);
      else assert.deepEqual([next.state, s.runs.run(run.id)!.turnsUsed], ["queued", 1], said);
    }
});

// Round 6: a file can be read and still say nothing. What each can hold: test/git-project.test.ts.
test("nor past it, or past a used-up limit, by a worktree whose git files can be read but make no sense", async () => {
  const broken = [
    ["commondir", "empty", () => ""],
    ["commondir", "blank", () => " \n"],
    ["commondir", "cut off", () => ".."],
    ["pointer", "empty", () => ""],
    ["pointer", "cut off at the repository", (text: string) => `${text.slice(0, text.indexOf("worktrees") - 1)}\n`],
  ] as const;
  for (const [which, said, content] of broken) {
    const s = linkedRepo();
    const run = await s.startedHere(1);
    const file = s.w1[which];
    const text = readFileSync(file, "utf8");
    // Paused between the reservation and the handoff.
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.R1, s.toW1, "allowed while the files were whole");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.runs.run(run.id)!.turnsUsed, 1, said);
    s.runs.pause(run.id);
    writeFileSync(file, content(text));
    g.open();
    const stopped = await sending;
    const held = [stopped.state, stopped.reason, s.beta.dispatched.length];
    assert.deepEqual(held, ["failed", TEAM_REFUSALS.unplaced, 0], `${which} ${said}`);
    assert.deepEqual([s.runs.run(run.id)!.turnsUsed, Object.values(s.turns())], [0, ["returned"]], `${which} ${said}`);
    // The limit used up: the owner's page names the repository's run, and nothing passes it as another project's.
    s.beta.state.preparing = null;
    writeFileSync(file, text);
    s.runs.resume(run.id);
    assert.equal((await s.send(s.R1, s.toW1, "the only turn")).state, "queued", said);
    const full = await s.send(s.R1, s.toW1, "whole files, no turn left");
    assert.deepEqual([full.state, full.reason], ["denied", TEAM_REFUSALS.turnLimit], said);
    writeFileSync(file, content(text));
    const past = await s.send(s.R1, s.toW1, "no turn left, and the files make no sense");
    assert.deepEqual([past.state, past.reason], ["denied", TEAM_REFUSALS.unplaced], `${which} ${said}`);
    assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed], [1, 1], `${which} ${said}`);
    writeFileSync(file, text);
  }
});

test("nor is a delivery decided while they can't be read: not by messaging's memory, and not as the enclosing project's", async () => {
  const s = linkedRepo();
  const run = await s.startedHere();
  assert.equal((await s.send(s.R1, s.toW1, "read")).state, "queued");
  const refused = async (from: AgentSessionPrincipal, to: { agent: string; sessionId: string }, reason: string, said: string) => {
    const before = [s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed, s.count("SELECT COUNT(*) AS n FROM team_turns")];
    const r = await s.send(from, to, said);
    assert.deepEqual([r.state, r.reason], ["denied", reason], said);
    assert.deepEqual([s.beta.dispatched.length, s.runs.run(run.id)!.turnsUsed, s.count("SELECT COUNT(*) AS n FROM team_turns")], before, said);
  };
  for (const state of ["running", "paused"] as const) {
    if (state === "paused") s.runs.pause(run.id);
    // Messaging's own guards still remember w1 for a few seconds, and allow it.
    assert.equal(s.projects.place(s.w1.folder)?.project?.id, s.project);
    let release = locked(s.w1.pointer);
    await refused(s.R1, s.toW1, TEAM_REFUSALS.unplaced, `${state}: remembered`);
    // Read now, w2 falls through to the registered folder around it, which e1 may message.
    release();
    release = locked(s.w2.pointer);
    s.forget();
    assert.equal(s.projects.place(s.w2.folder)?.project?.kind, "folder", "what messaging's guards see");
    await refused(s.E1, s.toW2, TEAM_REFUSALS.unplaced, `${state}: the enclosing project`);
    // Pause all needs no project, and is said first.
    s.runs.pauseAll();
    await refused(s.E1, s.toW2, TEAM_REFUSALS.pausedAll, `${state}: everything paused`);
    s.runs.resumeAll();
    // The owner's own message is never held.
    assert.equal((await s.owner(s.toW2, `${state}: from the owner`)).state, "queued");
    release();
    s.forget();
  }
  // A run in another project, which nothing ties w2 to: decided as before Team. So it is with no run anywhere.
  s.runs.stop(run.id);
  const other = await s.started(5);
  const release = locked(s.w2.pointer);
  s.forget();
  assert.equal((await s.send(s.E1, s.toW2, "a run in another project")).state, "queued");
  s.runs.stop(other.run.id);
  assert.equal((await s.send(s.E1, s.toW2, "no run is open")).state, "queued");
  release();
});

// ---- the review of 23 December (round 7): a run affects only its own project's sessions ----

/**
 * A Git file cut off half way, and never where the path in it names a folder that exists: the rest of the app takes
 * such a .git for a repository of its own. How long the temporary folder's path is would decide which it is.
 */
function cutOff(text: string): string {
  let cut = text.slice(0, text.length >> 1);
  const names = () => cut.replace("gitdir: ", "");
  while (isAbsolute(names()) && existsSync(names())) cut = cut.slice(0, -1);
  return cut;
}

/** Every way a worktree's files can be damaged, by the file and what it then holds: null is missing, "locked" is held by another program. */
const DAMAGED: Array<["pointer" | "commondir" | "gitdir", string, (text: string) => string | null]> = [
  ...(["pointer", "commondir", "gitdir"] as const).flatMap((file) =>
    (
      [
        ["empty", () => ""],
        ["blank", () => " \n"],
        ["cut off", cutOff],
        ["a path that doesn't exist", (text) => `${text.startsWith("gitdir: ") ? "gitdir: " : ""}${join(root, "gone")}\n`],
        ["its own folder", (text) => `${text.startsWith("gitdir: ") ? "gitdir: " : ""}.\n`],
        ["locked", () => "locked"],
      ] as Array<[string, (text: string) => string | null]>
    ).map(([said, content]) => [file, said, content] as ["pointer" | "commondir" | "gitdir", string, (text: string) => string | null]),
  ),
  ["pointer", "a wrong prefix", (text) => text.replace("gitdir: ", "gitdir=")],
  ["pointer", "cut off at the repository", (text) => `${text.slice(0, text.indexOf("worktrees") - 1)}\n`],
  ["pointer", "missing", () => null],
  ["commondir", "missing", () => null],
  ["gitdir", "missing", () => null],
];

/** The damage that leaves the worktree's project as plain as before: gitdir says nothing of it, and the rest still names its repository. */
const told = (file: string) => file === "gitdir";

/** Damages a file until the returned function puts it back. */
function damage(file: string, content: (text: string) => string | null): () => void {
  const text = readFileSync(file, "utf8");
  const now = content(text);
  if (now === "locked") return locked(file);
  if (now === null) rmSync(file);
  else writeFileSync(file, now);
  return () => writeFileSync(file, text);
}

/** A repository whose Git folder is kept elsewhere, as `git init --separate-git-dir` leaves it: nothing there names the checkout. */
function separateRepo(at: string, checkout = folder(join(at, "checkout"))) {
  const gitFolder = folder(join(at, "git-folder"));
  for (const part of ["objects", "refs"]) folder(join(at, "git-folder", part));
  writeFileSync(join(gitFolder, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(gitFolder, "config"), "[core]\n\tbare = false\n");
  writeFileSync(join(checkout, ".git"), `gitdir: ${gitFolder}\n`);
  return { checkout };
}

/** linkedRepo, and beside it another repository with a worktree and a leader (z1), where a run can be open. */
function besideARun(opts: Parameters<typeof setup>[0] = {}) {
  const s = linkedRepo({ policy: { sendsPerMinute: 60 }, ...opts });
  const at = `busy-${linkedRepos}`;
  const busy = folder(join(at, "repo"));
  const tree = worktree(join(at, "repo"), join(at, "tree"), "tree");
  s.alpha.sessions.z1 = busy;
  s.beta.sessions.z2 = tree.folder;
  const project = s.projects.placeUncached(busy)!.project!.id;
  return {
    ...s,
    tree,
    busy: project,
    Z1: who("alpha", "z1", busy),
    toZ2: { agent: "beta", sessionId: "z2" },
    async startedThere(turnLimit = 5) {
      s.claims.setSettings(project, { mode: "ask", team: "ask" });
      const leader = (await s.claims.designate(project, "alpha:z1", "leader-2")).designation;
      return s.runs.start(project, { goal: "Something else.", leader, turnLimit });
    },
  };
}

test("another project's run changes nothing for a project it isn't about, whatever that project's git files hold: the same before, during, paused, at its limit and after", async () => {
  const separate = separateRepo(`separate-${++linkedRepos}`);
  const cases: Array<[string, (s: ReturnType<typeof besideARun>) => () => void]> = [
    ["nothing damaged", () => () => {}],
    ...DAMAGED.map(
      ([file, said, content]) =>
        [`${file} ${said}`, (s: ReturnType<typeof besideARun>) => [s.w1, s.w2].map((w) => damage(w[file], content)).reduce((a, b) => () => (a(), b()))] as [
          string,
          (s: ReturnType<typeof besideARun>) => () => void,
        ],
    ),
    [
      "moved by hand",
      (s) => {
        const moved = `${s.w1.folder}-moved`;
        renameSync(s.w1.folder, moved);
        s.beta.sessions.w1 = moved;
        return () => {};
      },
    ],
  ];
  let queued = 0;
  for (const [said, broken] of cases) {
    const s = besideARun();
    s.alpha.sessions.s1 = separate.checkout;
    s.beta.sessions.s2 = separate.checkout;
    const S1 = who("alpha", "s1", separate.checkout);
    const mend = broken(s);
    /** One message each way it can go: along the repository, from the folder around it, in the separate checkout, and one damaged while it waits. */
    const messages = async () => {
      const out: unknown[] = [];
      const note = (r: { state: string; reason?: string }) => out.push([r.state, r.reason ?? null]);
      s.forget();
      note(await s.send(s.R1, s.toW1, "along"));
      note(await s.send(s.E1, s.toW2, "from around it"));
      note(await s.send(S1, { agent: "beta", sessionId: "s2" }, "in the separate checkout"));
      note(await s.owner(s.toW1, "from the owner"));
      return out;
    };
    const before = await messages();
    queued += before.filter((r) => (r as unknown[])[0] === "queued").length;
    const run = await s.startedThere(1);
    assert.deepEqual(await messages(), before, `${said}: running`);
    s.runs.pause(run.id);
    assert.deepEqual(await messages(), before, `${said}: paused`);
    s.runs.resume(run.id);
    assert.equal((await s.send(s.Z1, s.toZ2, "the run's only turn")).state, "queued");
    assert.equal((await s.send(s.Z1, s.toZ2, "none left")).reason, TEAM_REFUSALS.turnLimit);
    assert.deepEqual(await messages(), before, `${said}: at its limit`);
    s.runs.stop(run.id);
    assert.deepEqual(await messages(), before, `${said}: after`);
    assert.deepEqual([s.count("SELECT COUNT(*) AS n FROM team_turns"), s.runs.run(run.id)!.turnsUsed], [1, 1], said);
    mend();
  }
  assert.ok(queued > cases.length * 2, "the separate checkout's and the owner's always go, at least");
});

test("nor when the files are damaged while a message waits for its client", async () => {
  for (const [file, said, content] of DAMAGED) {
    const s = besideARun();
    const run = await s.startedThere();
    s.runs.pause(run.id);
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.R1, s.toW1, "allowed while the files were whole");
    await new Promise((r) => setTimeout(r, 5));
    const mend = damage(s.w1[file], content);
    g.open();
    assert.equal((await sending).state, "queued", `${file} ${said}`);
    mend();
  }
});

test("the run's own project: a worktree with any one damaged file is still held by its pause and its limit", async () => {
  for (const [file, said, content] of DAMAGED) {
    const s = besideARun();
    const run = await s.startedThere(1);
    // Allowed and counted, then paused and damaged while the client starts.
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.Z1, s.toZ2, "allowed while the files were whole");
    await new Promise((r) => setTimeout(r, 5));
    s.runs.pause(run.id);
    let mend = damage(s.tree[file], content);
    g.open();
    const stopped = await sending;
    const reason = told(file) ? TEAM_REFUSALS.runPaused : TEAM_REFUSALS.unplaced;
    assert.deepEqual([stopped.state, stopped.reason, s.beta.dispatched.length], ["failed", reason, 0], `${file} ${said}`);
    mend();
    s.beta.state.preparing = null;
    s.runs.resume(run.id);
    // The same with nothing recorded of the worktree yet: a new ledger's first message to it.
    const fresh = besideARun();
    fresh.beta.sessions.z2 = s.tree.folder;
    fresh.alpha.sessions.z1 = s.busy;
    fresh.claims.setSettings(s.busy, { mode: "ask", team: "ask" });
    const leader = (await fresh.claims.designate(s.busy, "alpha:z1", "leader-2")).designation;
    fresh.runs.start(s.busy, { goal: "The same project.", leader, turnLimit: 1 });
    assert.equal(fresh.projects.place(s.tree.folder)?.project?.id, s.busy, "messaging remembers it");
    mend = damage(s.tree[file], content);
    const first = await fresh.send(s.Z1, s.toZ2, "never counted here before");
    if (told(file)) {
      assert.deepEqual([first.state, fresh.count("SELECT SUM(turns_used) AS n FROM team_runs")], ["queued", 1], `${file} ${said}: counted`);
      assert.equal((await fresh.send(s.Z1, s.toZ2, "one too many")).reason, TEAM_REFUSALS.turnLimit, `${file} ${said}: counted`);
    } else assert.deepEqual([first.state, first.reason], ["denied", TEAM_REFUSALS.unplaced], `${file} ${said}: nothing recorded`);
    mend();
  }
});

test("a worktree that nothing on disk ties to the run's project any more is held where the run last counted it, and only there", async () => {
  const s = besideARun();
  const run = await s.startedThere(5);
  assert.equal((await s.send(s.Z1, s.toZ2, "counted here")).state, "queued");
  s.runs.pause(run.id);
  // Its .git file is empty, or gone altogether, and git has forgotten it.
  rmSync(dirname(s.tree.gitdir), { recursive: true });
  for (const content of [null, ""]) {
    if (content === null) rmSync(s.tree.pointer);
    else writeFileSync(s.tree.pointer, content);
    assert.equal(s.projects.projectNow(s.tree.folder), content === null ? null : undefined);
    assert.equal(s.projects.whereNow(s.tree.folder).claimedBy(s.busy), false);
    assert.equal(s.projects.place(s.tree.folder)?.project?.id, s.busy, "messaging still remembers it");
    const held = await s.send(s.Z1, s.toZ2, "past the pause?");
    assert.deepEqual([held.state, held.reason], ["denied", TEAM_REFUSALS.unplaced]);
  }
  // Also from a folder inside it.
  const g = gate();
  s.runs.resume(run.id);
  const inner = folder(join(`busy-${linkedRepos}`, "tree", "src"));
  s.beta.integration.sessions!.folderNow = () => inner;
  assert.equal((await s.send(s.Z1, s.toZ2, "inside it")).reason, TEAM_REFUSALS.unplaced);
  // The session moved to another project's checkout: what was counted was the old folder.
  const separate = separateRepo(`separate-${++linkedRepos}`);
  s.beta.integration.sessions!.folderNow = () => separate.checkout;
  s.beta.sessions.z2 = separate.checkout;
  s.alpha.sessions.s1 = separate.checkout;
  s.beta.state.preparing = g.promise;
  const sending = s.send(who("alpha", "s1", separate.checkout), s.toZ2, "where it works now");
  g.open();
  assert.equal((await sending).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
});

test("a run in a separate checkout's own project counts it, and so does the repository's run a worktree moved by hand", async () => {
  const s = besideARun();
  const separate = separateRepo(`separate-${++linkedRepos}`);
  s.alpha.sessions.s1 = separate.checkout;
  s.beta.sessions.s2 = separate.checkout;
  const S1 = who("alpha", "s1", separate.checkout);
  const toS2 = { agent: "beta", sessionId: "s2" };
  const its = realpathSync.native(separate.checkout);
  s.claims.setSettings(its, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(its, "alpha:s1", "leader-2")).designation;
  const own = s.runs.start(its, { goal: "In a separate checkout.", leader, turnLimit: 1 });
  assert.equal((await s.send(S1, toS2, "as git init leaves it")).state, "queued");
  assert.equal(s.runs.run(own.id)!.turnsUsed, 1);
  assert.equal((await s.send(S1, toS2, "one too many")).reason, TEAM_REFUSALS.turnLimit);

  const run = await s.startedThere(1);
  const moved = `${s.tree.folder}-moved`;
  renameSync(s.tree.folder, moved);
  s.beta.sessions.z2 = moved;
  assert.equal((await s.send(s.Z1, s.toZ2, "moved by hand")).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
  assert.equal((await s.send(s.Z1, s.toZ2, "one too many")).reason, TEAM_REFUSALS.turnLimit);
});

// ---- the review of 23 December (round 8) ----

test("a run holds no healthy project nested inside its own: a separate Git folder, a submodule, an ordinary repository, a bare repository's worktree", async () => {
  const nested: Array<[string, (at: string, inside: string) => string]> = [
    ["a Git folder kept elsewhere", (at, inside) => (separateRepo(at, inside), inside)],
    [
      "a submodule",
      (at, inside) => {
        // As git keeps it: its Git folder inside the repository's own.
        const own = join(dirname(inside), ".git", "modules", "nested");
        for (const part of ["objects", "refs"]) mkdirSync(join(own, part), { recursive: true });
        writeFileSync(join(own, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(own, "config"), "[core]\n\tworktree = ../../../nested\n");
        writeFileSync(join(inside, ".git"), "gitdir: ../.git/modules/nested\n");
        return inside;
      },
    ],
    [
      "an ordinary repository",
      (_at, inside) => {
        for (const part of ["objects", "refs"]) mkdirSync(join(inside, ".git", part), { recursive: true });
        writeFileSync(join(inside, ".git", "HEAD"), "ref: refs/heads/main\n");
        return inside;
      },
    ],
    [
      "a bare repository's worktree",
      (at, inside) => {
        const bare = folder(join(at, "bare.git"));
        for (const part of ["objects", "refs", "worktrees/nested"]) folder(join(at, "bare.git", part));
        writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(bare, "worktrees", "nested", "commondir"), "../..\n");
        writeFileSync(join(bare, "worktrees", "nested", "gitdir"), `${join(inside, ".git")}\n`);
        writeFileSync(join(inside, ".git"), `gitdir: ${join(bare, "worktrees", "nested")}\n`);
        return bare;
      },
    ],
  ];
  for (const [said, make] of nested) {
    const s = besideARun();
    const inside = folder(join(`busy-${linkedRepos}`, "repo", "nested"));
    const id = realpathSync.native(make(`nested-${linkedRepos}`, inside));
    assert.equal(s.projects.placeUncached(inside)?.project?.id, id, `${said}: the project it is in on main`);
    s.alpha.sessions.n1 = inside;
    s.beta.sessions.n2 = inside;
    const N1 = who("alpha", "n1", inside);
    const toN2 = { agent: "beta", sessionId: "n2" };
    const run = await s.startedThere(1);
    const goes = async (when: string) => {
      s.forget();
      assert.equal((await s.send(N1, toN2, when)).state, "queued", `${said}: ${when}`);
    };
    await goes("running");
    s.runs.pause(run.id);
    await goes("paused");
    s.runs.resume(run.id);
    assert.equal((await s.send(s.Z1, s.toZ2, "the run's only turn")).state, "queued");
    assert.equal((await s.send(s.Z1, s.toZ2, "one too many")).reason, TEAM_REFUSALS.turnLimit);
    await goes("at its limit");
    // Paused and at its limit while a message waits for its client.
    s.runs.setLimit(run.id, 2);
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(N1, toN2, "waiting");
    await new Promise((r) => setTimeout(r, 5));
    s.runs.pause(run.id);
    g.open();
    assert.equal((await sending).state, "queued", `${said}: waiting`);
    assert.deepEqual([s.count("SELECT COUNT(*) AS n FROM team_turns"), s.runs.run(run.id)!.turnsUsed], [1, 1], said);
  }
});

test("a worktree whose .git file is gone is still held by its repository's run, whatever project is around it, and by no other", async () => {
  for (const where of ["on its own", "in a registered folder", "in another repository, with a run of its own"] as const) {
    const s = linkedRepo();
    let tree = where === "on its own" ? s.w1 : s.w2;
    const to = where === "on its own" ? s.toW1 : s.toW2;
    const run = await s.startedHere(1);
    let around: string | null = null;
    if (where.startsWith("in another")) {
      const at = `linked-${linkedRepos}`;
      worktree(join(at, "other"), join(at, "other-tree"), "other");
      tree = worktree(join(at, "repo"), join(at, "other", "nested"), "w3");
      s.beta.sessions.w2 = tree.folder;
      around = realpathSync.native(join(root, at, "other"));
      s.alpha.sessions.o1 = around;
      s.claims.setSettings(around, { mode: "ask", team: "ask" });
      const leader = (await s.claims.designate(around, "alpha:o1", "leader-2")).designation;
      s.runs.start(around, { goal: "The project around it.", leader, turnLimit: 5 });
    }
    // Paused between the reservation and the handoff, with its folder's project not read again by messaging.
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.R1, to, "allowed while the file was there");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.runs.run(run.id)!.turnsUsed, 1, where);
    s.runs.pause(run.id);
    const mend = damage(tree.pointer, () => null);
    assert.equal(s.projects.projectNow(tree.folder), s.projects.placeUncached(tree.folder)?.project?.id ?? null, "as the rest of the app has it");
    g.open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason, s.beta.dispatched.length], ["failed", TEAM_REFUSALS.unplaced, 0], where);
    assert.equal(s.runs.run(run.id)!.turnsUsed, 0, where);
    mend();
    s.beta.state.preparing = null;
    s.runs.resume(run.id);
    assert.equal((await s.send(s.R1, to, "the only turn")).state, "queued", where);
    damage(tree.pointer, () => null);
    const past = await s.send(s.R1, to, "no turn left, and the file is gone");
    assert.deepEqual([past.state, past.reason], ["denied", TEAM_REFUSALS.unplaced], where);
    assert.equal(s.beta.dispatched.length, 1, where);
    // The project around it counts nothing for it either.
    if (around) assert.equal(s.runs.openRun(around)!.turnsUsed, 0, where);
    // With that run over, it is part of what is around it.
    s.runs.stop(run.id);
    if (around) s.runs.stop(s.runs.openRun(around)!.id);
    assert.equal((await s.send(s.R1, to, "no run")).state, "queued", where);
  }
});

// ---- the review of 23 December (round 9): both lookups count, and a project that is gone claims nothing ----

test("a checkout the two lookups place apart is held by the run of either, and by both when both have one", async () => {
  /** A worktree whose .git is a junction to its administrative folder, with a whole path in its commondir: git works in it. */
  const apart = () => {
    const s = besideARun();
    const at = `busy-${linkedRepos}`;
    rmSync(s.tree.pointer);
    symlinkSync(dirname(s.tree.commondir), s.tree.pointer, "junction");
    writeFileSync(s.tree.commondir, `${join(s.busy, ".git")}\n`);
    const checkout = realpathSync.native(join(root, at, "tree"));
    assert.deepEqual([s.projects.placeUncached(checkout)?.project?.id, s.projects.projectNow(checkout)], [checkout, s.busy]);
    s.alpha.sessions.t1 = checkout;
    s.beta.sessions.t2 = checkout;
    const send = (text: string) => s.send(who("alpha", "t1", checkout), { agent: "beta", sessionId: "t2" }, text);
    const there = async (turnLimit: number) => {
      s.claims.setSettings(checkout, { mode: "ask", team: "ask" });
      // No Team leader is appointed where the lookups differ (Projects.onlyProject): it was, while the folder was registered.
      assert.equal(s.projects.onlyProject(checkout), undefined);
      s.projects.register(checkout);
      const leader = (await s.claims.designate(checkout, "alpha:t1", "leader-2")).designation;
      s.projects.unregister(checkout);
      return s.runs.start(checkout, { goal: "In the checkout.", leader, turnLimit });
    };
    return { ...s, checkout, sendThere: send, there };
  };
  for (const which of ["the checkout's", "the repository's"] as const) {
    const s = apart();
    const run = which === "the checkout's" ? await s.there(1) : await s.startedThere(1);
    s.runs.pause(run.id);
    const paused = await s.sendThere("paused");
    assert.deepEqual([paused.state, paused.reason], ["denied", TEAM_REFUSALS.runPaused], which);
    s.runs.resume(run.id);
    assert.equal((await s.sendThere("the only turn")).state, "queued", which);
    const full = await s.sendThere("one too many");
    assert.deepEqual([full.state, full.reason, s.runs.run(run.id)!.turnsUsed], ["denied", TEAM_REFUSALS.turnLimit, 1], which);
    // Paused while it waits for its client.
    s.runs.setLimit(run.id, 2);
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.sendThere("waiting");
    await new Promise((r) => setTimeout(r, 20));
    s.runs.pause(run.id);
    g.open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason, s.runs.run(run.id)!.turnsUsed], ["failed", TEAM_REFUSALS.runPaused, 1], which);
  }
  // A run in each: a delivery takes a turn of both, or of neither.
  const s = apart();
  const [own, repository] = [await s.there(2), await s.startedThere(1)];
  const used = () => [s.runs.run(own.id)!.turnsUsed, s.runs.run(repository.id)!.turnsUsed];
  for (const run of [own, repository]) {
    s.runs.pause(run.id);
    assert.equal((await s.sendThere("either pause holds")).reason, TEAM_REFUSALS.runPaused);
    s.runs.resume(run.id);
  }
  assert.deepEqual(used(), [0, 0]);
  s.beta.state.next = "refused";
  assert.equal((await s.sendThere("refused by its client")).state, "failed");
  assert.deepEqual(used(), [0, 0], "given back to both");
  s.beta.state.next = "queued";
  assert.equal((await s.sendThere("counted by both")).state, "queued");
  assert.deepEqual(used(), [1, 1]);
  // Either one's limit holds, and the other isn't charged.
  assert.equal((await s.sendThere("the repository's has none left")).reason, TEAM_REFUSALS.turnLimit);
  assert.deepEqual(used(), [1, 1]);
  s.runs.setLimit(repository.id, 5);
  s.runs.setLimit(own.id, 1);
  assert.equal((await s.sendThere("the checkout's has none left")).reason, TEAM_REFUSALS.turnLimit);
  assert.deepEqual(used(), [1, 1]);
  s.runs.setLimit(own.id, 2);
  // The same at the last look: the second run is started while the message waits, with no turn to spare.
  s.runs.stop(repository.id);
  const g = gate();
  s.beta.state.preparing = g.promise;
  const sending = s.sendThere("a run starts while it waits");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(used(), [2, 1]);
  const next = s.runs.start(s.busy, { goal: "Another.", leader: s.runs.run(repository.id)!.leader!, turnLimit: 1 });
  g.open();
  assert.equal((await sending).state, "queued");
  assert.deepEqual([...used(), s.runs.run(next.id)!.turnsUsed], [2, 1, 1]);
});

test("a recipient whose source can't say where it works now is held by whichever run claims the folder it was listed in", async () => {
  for (const which of ["pointer", "commondir"] as const) {
    const s = linkedRepo();
    let known = true;
    s.beta.integration.sessions!.folderNow = (id) => (known ? (s.beta.sessions[id] ?? null) : undefined);
    const run = await s.startedHere();
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.R1, s.toW1, "allowed while it could");
    await new Promise((r) => setTimeout(r, 20));
    known = false;
    const mend = damage(s.w1[which], () => null);
    s.runs.pause(run.id);
    g.open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason, s.runs.run(run.id)!.turnsUsed], ["failed", TEAM_REFUSALS.unplaced, 0], which);
    mend();
  }
});

test("a run whose project the owner unregistered claims nothing: its folder is decided as part of the project around it, with Team off there", async () => {
  // The project around it is a registered folder, or a repository.
  for (const kind of ["registered", "repository"] as const) {
    let failing = false;
    const s = setup({ policy: { sendsPerMinute: 60 }, lookupsFail: () => failing });
    const at = `parent-${kind}`;
    const parent = folder(at);
    if (kind === "registered") assert.ok(s.projects.register(parent).ok);
    else worktree(at, `${at}-tree`, "tree");
    const nested = folder(join(at, "nested"));
    assert.ok(s.projects.register(nested).ok);
    Object.assign(s.alpha.sessions, { p1: parent, n1: nested });
    Object.assign(s.beta.sessions, { n2: nested });
    const [P, N] = [who("alpha", "p1", parent), who("alpha", "n1", nested)];
    const toN2 = { agent: "beta", sessionId: "n2" };
    const [parentId, id] = [parent, nested].map((f) => realpathSync.native(f)) as [string, string];
    s.claims.setSettings(id, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(id, "alpha:n1", "leader-2")).designation;
    const run = s.runs.start(id, { goal: "In the nested folder.", leader, turnLimit: 2 });
    assert.equal((await s.send(N, toN2, "counted there")).state, "queued", kind);
    s.runs.pause(run.id);
    assert.equal((await s.send(N, toN2, "held there")).reason, TEAM_REFUSALS.runPaused, kind);
    // Unregistered while a message waits for its client, and the run still open.
    s.runs.resume(run.id);
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(N, toN2, "waiting");
    await new Promise((r) => setTimeout(r, 20));
    s.runs.pause(run.id);
    s.projects.unregister(nested);
    assert.deepEqual([s.projects.placeUncached(nested)?.project?.id, s.projects.projectNow(nested)], [parentId, parentId], kind);
    g.open();
    assert.equal((await sending).state, "queued", `${kind}: waiting`);
    s.beta.state.preparing = null;
    const goes = async (when: string) => {
      for (const from of [P, N]) assert.equal((await s.send(from, toN2, when)).state, "queued", `${kind}: ${when}`);
    };
    await goes("paused");
    s.runs.resume(run.id);
    await goes("at its limit");
    assert.equal(s.runs.run(run.id)!.turnsUsed, 2, kind);
    // Registered again, it is that project again, and the same run holds it.
    s.projects.register(nested);
    assert.equal((await s.send(N, toN2, "registered again")).reason, TEAM_REFUSALS.turnLimit, kind);
    s.runs.pause(run.id);
    assert.equal((await s.send(N, toN2, "registered again, paused")).reason, TEAM_REFUSALS.runPaused, kind);
    // Also when its folder doesn't answer; unregistered then, it claims nothing.
    failing = true;
    assert.equal((await s.send(N, toN2, "registered, and it doesn't answer")).reason, TEAM_REFUSALS.unplaced, kind);
    s.projects.unregister(id);
    assert.equal(s.projects.whereNow(nested).claimedBy(id, true), false, kind);
  }
});

test("from the side of the project around it: its run holds a nested folder only while that folder is part of it", async () => {
  const s = setup({ policy: { sendsPerMinute: 60 } });
  const parent = folder("around-nested");
  const nested = folder(join("around-nested", "nested"));
  assert.ok(s.projects.register(parent).ok);
  Object.assign(s.alpha.sessions, { p1: parent, n1: nested });
  Object.assign(s.beta.sessions, { p2: parent, n2: nested });
  const [P, N] = [who("alpha", "p1", parent), who("alpha", "n1", nested)];
  const [toP2, toN2] = ["p2", "n2"].map((sessionId) => ({ agent: "beta", sessionId })) as [typeof toA1, typeof toA1];
  const id = realpathSync.native(parent);
  s.claims.setSettings(id, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(id, "alpha:p1", "leader-2")).designation;
  const run = s.runs.start(id, { goal: "In the folder around it.", leader, turnLimit: 5 });
  const used = () => s.runs.run(run.id)!.turnsUsed;
  assert.equal((await s.send(N, toN2, "part of it")).state, "queued");
  assert.equal(used(), 1);
  // Its own project from now on: neither held nor counted, though the last turn for this folder was counted by the run.
  s.projects.register(nested);
  s.runs.pause(run.id);
  assert.equal((await s.send(N, toN2, "a project of its own")).state, "queued");
  s.projects.unregister(nested);
  assert.equal((await s.send(N, toN2, "part of it again")).reason, TEAM_REFUSALS.runPaused);
  s.projects.register(nested);
  // The run's own project unregistered, as a message in it waits: it is in no project, and the run holds none.
  s.runs.resume(run.id);
  const g = gate();
  s.beta.state.preparing = g.promise;
  const sending = s.send(P, toP2, "waiting");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(used(), 2);
  s.runs.pause(run.id);
  s.projects.unregister(parent);
  assert.equal(s.projects.projectNow(parent), null);
  g.open();
  assert.equal((await sending).state, "queued");
  s.beta.state.preparing = null;
  assert.equal((await s.send(N, toN2, "the nested project goes on")).state, "queued");
  // As on main, a session in no project has no peers.
  const alone = await s.send(P, toP2, "in no project");
  assert.deepEqual([alone.state, Object.values(TEAM_REFUSALS).includes(alone.reason as never)], ["denied", false]);
});

test("a repository whose .git is gone still holds: in its checkout, below it, and in its worktrees, whatever is around them", async () => {
  for (const around of ["nothing", "a registered folder", "a registered folder with a run"] as const) {
    const s = besideARun();
    const deep = folder(join(`busy-${linkedRepos}`, "repo", "src"));
    // A worktree whose folder no turn was ever counted for, and one inside the repository's own checkout.
    const at = `busy-${linkedRepos}`;
    const uncounted = worktree(join(at, "repo"), join(at, "uncounted"), "uncounted");
    const inside = worktree(join(at, "repo"), join(at, "repo", "inside"), "inside");
    Object.assign(s.beta.sessions, { z3: s.busy, z4: deep, z5: uncounted.folder, z6: inside.folder });
    if (around !== "nothing") assert.ok(s.projects.register(folder(at)).ok);
    const run = await s.startedThere(2);
    if (around === "a registered folder with a run") {
      s.alpha.sessions.y1 = folder(at);
      const outer = realpathSync.native(folder(at));
      s.claims.setSettings(outer, { mode: "ask", team: "ask" });
      const leader = (await s.claims.designate(outer, "alpha:y1", "leader-2")).designation;
      s.runs.start(outer, { goal: "Around it.", leader, turnLimit: 50 });
    }
    const git = join(s.busy, ".git");
    const all = ["z2", "z3", "z4", "z5", "z6"].map((sessionId) => ({ agent: "beta", sessionId }));
    for (const f of [s.Z1.workspace, s.busy, deep, s.tree.folder, uncounted.folder, inside.folder])
      assert.equal(s.projects.place(f)?.project?.id, s.busy, "messaging remembers it");
    /** One message to each session, while the repository's .git is somewhere else. */
    const each = async (reason: string, when: string) => {
      renameSync(git, `${git}-away`);
      for (const to of all) {
        const held = await s.send(s.Z1, to, when);
        assert.deepEqual([held.state, held.reason], ["denied", reason], `${around}: ${to.sessionId}, ${when}`);
      }
      renameSync(`${git}-away`, git);
    };
    s.runs.pause(run.id);
    await each(TEAM_REFUSALS.unplaced, "paused");
    s.runs.resume(run.id);
    // Gone while a message waits for its client, and the run paused.
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.Z1, all[1]!, "waiting");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
    s.runs.pause(run.id);
    renameSync(git, `${git}-away`);
    g.open();
    const stopped = await sending;
    assert.deepEqual([stopped.state, stopped.reason, s.runs.run(run.id)!.turnsUsed], ["failed", TEAM_REFUSALS.unplaced, 0], around);
    renameSync(`${git}-away`, git);
    s.beta.state.preparing = null;
    s.runs.resume(run.id);
    for (const _ of [1, 2]) assert.equal((await s.send(s.Z1, all[1]!, "its turns")).state, "queued");
    await each(TEAM_REFUSALS.unplaced, "at its limit");
    assert.equal((await s.send(s.Z1, all[1]!, "there again")).reason, TEAM_REFUSALS.turnLimit, around);
    assert.equal(s.runs.run(run.id)!.turnsUsed, 2, around);
  }
});

test("a repository that was also registered is one still after the owner unregisters it, and holds without its .git too", async () => {
  const s = besideARun();
  assert.ok(s.projects.register(s.busy).ok);
  const run = await s.startedThere(5);
  s.beta.sessions.z3 = s.busy;
  const toZ3 = { agent: "beta", sessionId: "z3" };
  assert.equal(s.projects.unregister(s.busy), true);
  s.runs.pause(run.id);
  assert.equal((await s.send(s.Z1, toZ3, "still its repository")).reason, TEAM_REFUSALS.runPaused);
  for (const f of [s.Z1.workspace, s.busy, s.tree.folder]) assert.equal(s.projects.place(f)?.project?.id, s.busy, "messaging remembers it");
  renameSync(join(s.busy, ".git"), join(s.busy, ".git-away"));
  assert.equal((await s.send(s.Z1, toZ3, "without its .git")).reason, TEAM_REFUSALS.unplaced);
  assert.equal((await s.send(s.Z1, s.toZ2, "its worktree")).reason, TEAM_REFUSALS.unplaced);
});

test("a run started after its folder was unregistered holds without its .git: the folder was a project again", async () => {
  const s = besideARun();
  const git = join(s.busy, ".git");
  assert.ok(s.projects.register(s.busy).ok);
  const first = await s.startedThere(5);
  renameSync(git, `${git}-away`);
  assert.equal(s.projects.unregister(s.busy), true);
  assert.equal(s.projects.whereNow(s.busy).claimedBy(s.busy), false, "no project while it has neither");
  renameSync(`${git}-away`, git);
  s.runs.stop(first.id);
  const run = s.runs.start(s.busy, { goal: "Another.", leader: s.runs.run(first.id)!.leader!, turnLimit: 5 });
  s.beta.sessions.z3 = s.busy;
  s.runs.pause(run.id);
  for (const f of [s.Z1.workspace, s.busy]) assert.equal(s.projects.place(f)?.project?.id, s.busy, "messaging remembers it");
  renameSync(git, `${git}-away`);
  assert.equal((await s.send(s.Z1, { agent: "beta", sessionId: "z3" }, "without its .git")).reason, TEAM_REFUSALS.unplaced);
});

test("a repository whose folder is gone claims nothing; one with a worktree that can't be read does", async () => {
  const s = besideARun();
  const run = await s.startedThere(5);
  assert.equal((await s.send(s.Z1, s.toZ2, "counted")).state, "queued");
  s.runs.pause(run.id);
  assert.equal(s.projects.place(s.tree.folder)?.project?.id, s.busy, "messaging remembers it");
  const release = locked(s.tree.pointer);
  assert.equal((await s.send(s.Z1, s.toZ2, "locked")).reason, TEAM_REFUSALS.unplaced);
  release();
  renameSync(s.busy, `${s.busy}-away`);
  assert.equal(s.projects.projectNow(s.tree.folder), undefined);
  assert.equal((await s.send(s.Z1, s.toZ2, "gone")).state, "queued");
  renameSync(`${s.busy}-away`, s.busy);
  assert.equal((await s.send(s.Z1, s.toZ2, "there again")).reason, TEAM_REFUSALS.runPaused);
});

// ---- the review of 23 December (round 10): inside a project counts only for the nearest one ----

/** What git needs of a repository, at this path. */
function gitFolder(at: string) {
  for (const part of ["objects", "refs"]) mkdirSync(join(at, part), { recursive: true });
  writeFileSync(join(at, "HEAD"), "ref: refs/heads/main\n");
}

test("a run doesn't hold a separate project inside its own, whatever a checkout nested in that one holds: the same before, during, paused, at its limit and after", async () => {
  for (const kind of ["registered", "a repository"] as const)
    for (const [said, content] of [
      ["locked", () => "locked"],
      ["empty", () => ""],
      ["cut off", cutOff],
      ["missing", () => null],
    ] as Array<[string, (text: string) => string | null]>) {
      const s = setup({ policy: { sendsPerMinute: 60 } });
      const at = `outer-${++linkedRepos}`;
      const [outer, inner] = [folder(at), folder(join(at, "inner"))].map((f) => realpathSync.native(f)) as [string, string];
      assert.ok(s.projects.register(outer).ok);
      if (kind === "registered") assert.ok(s.projects.register(inner).ok);
      else gitFolder(join(inner, ".git"));
      const { checkout } = separateRepo(`separate-${++linkedRepos}`, folder(join(at, "inner", "checkout")));
      Object.assign(s.alpha.sessions, { o1: outer, i1: inner });
      Object.assign(s.beta.sessions, { o2: outer, i2: checkout });
      const [O, I] = [who("alpha", "o1", outer), who("alpha", "i1", inner)];
      const [toO2, toI2] = ["o2", "i2"].map((sessionId) => ({ agent: "beta", sessionId })) as [typeof toA1, typeof toA1];
      const mend = damage(join(checkout, ".git"), content);
      assert.deepEqual([s.projects.placeUncached(checkout)?.project?.id, s.projects.projectNow(checkout)], [inner, content("") === null ? inner : undefined]);
      const goes = async (when: string) => assert.equal((await s.send(I, toI2, when)).state, "queued", `${kind}, ${said}: ${when}`);
      await goes("before");
      s.claims.setSettings(outer, { mode: "ask", team: "ask" });
      const leader = (await s.claims.designate(outer, "alpha:o1", "leader-2")).designation;
      const run = s.runs.start(outer, { goal: "Around it.", leader, turnLimit: 1 });
      await goes("running");
      s.runs.pause(run.id);
      await goes("paused");
      s.runs.resume(run.id);
      // The last turn was counted in a folder around it, which is no evidence for a project inside.
      assert.equal((await s.send(O, toO2, "the only turn")).state, "queued");
      assert.equal((await s.send(O, toO2, "one too many")).reason, TEAM_REFUSALS.turnLimit);
      await goes("at its limit");
      const g = gate();
      s.beta.state.preparing = g.promise;
      const sending = s.send(I, toI2, "waiting");
      await new Promise((r) => setTimeout(r, 5));
      s.runs.pause(run.id);
      g.open();
      assert.equal((await sending).state, "queued", `${kind}, ${said}: waiting`);
      s.beta.state.preparing = null;
      assert.deepEqual([s.runs.run(run.id)!.turnsUsed, s.count("SELECT COUNT(*) AS n FROM team_turns")], [1, 1], said);
      // With a run of its own, that one holds it, and still not the one around it.
      s.claims.setSettings(inner, { mode: "ask", team: "ask" });
      const own = (await s.claims.designate(inner, "alpha:i1", "leader-2")).designation;
      const its = s.runs.start(inner, { goal: "Its own.", leader: own, turnLimit: 1 });
      await goes("counted by its own run");
      assert.equal((await s.send(I, toI2, "one too many")).reason, TEAM_REFUSALS.turnLimit, said);
      s.runs.pause(its.id);
      assert.equal((await s.send(I, toI2, "its own pause")).reason, TEAM_REFUSALS.runPaused, said);
      s.runs.stop(its.id);
      s.runs.stop(run.id);
      await goes("after");
      mend();
    }
});

test("a Git file is cut off the same way however long the temporary folder's path is", () => {
  const real = realpathSync.native(root);
  // Half of each is the folder itself, the folder and its separator, or a name in it.
  for (const extra of [0, 1, 2, 3]) {
    const text = `gitdir: ${real}\\`.padEnd(2 * (`gitdir: ${real}`.length + extra), "x");
    const cut = cutOff(text);
    assert.ok(text.startsWith(cut) && cut.startsWith("gitdir: ") && !existsSync(cut.slice("gitdir: ".length)), cut);
  }
  assert.equal(cutOff("../..\n"), "../", "a relative one is cut half way");
});

test("a checkout whose .git is cut off at a folder that exists is a project of its own for the rest of the app: no run around it holds it", async () => {
  const s = setup();
  const at = `outer-${++linkedRepos}`;
  const [outer, inner] = [folder(at), folder(join(at, "inner"))].map((f) => realpathSync.native(f)) as [string, string];
  for (const f of [outer, inner]) assert.ok(s.projects.register(f).ok);
  const checkout = realpathSync.native(separateRepo(`separate-${++linkedRepos}`, folder(join(at, "inner", "checkout"))).checkout);
  writeFileSync(join(checkout, ".git"), `gitdir: ${root}`);
  assert.deepEqual([s.projects.placeUncached(checkout)?.project?.id, s.projects.projectNow(checkout)], [checkout, undefined]);
  for (const project of [outer, inner]) {
    s.alpha.sessions.n1 = project;
    s.claims.setSettings(project, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(project, "alpha:n1", "leader-2")).designation;
    const run = s.runs.start(project, { goal: "Around it.", leader, turnLimit: 5 });
    s.runs.pause(run.id);
    assert.deepEqual([asks(s, project), asks(s, checkout)], [TEAM_REFUSALS.runPaused, "goes"], project);
    s.runs.stop(run.id);
  }
});

/** Asks the paused run's limiter about a session in this folder, as the messenger does. */
const asks = (s: ReturnType<typeof setup>, at: string, message = "msg-asked") => {
  const answer = s.runs.limiter.claim!({
    messageId: message,
    from: A1,
    to: toB1,
    where: () => s.projects.whereNow(at),
    now: 5,
  });
  return answer.ok ? "goes" : answer.reason;
};

test("three folders, one inside another, each registered, a repository or neither: a run holds exactly the folders whose nearest readable or known project is its own", async () => {
  const s = setup();
  type Kind = "neither" | "registered" | "repository" | "checkout";
  const KINDS: Kind[] = ["neither", "registered", "repository", "checkout"];
  // What happens to a .git. After the first two, nothing at the folder says it was a project; its own run still knows.
  const HOW: Array<[string, Kind[]]> = [
    ["missing", ["repository", "checkout"]],
    ["empty", ["checkout"]],
    ["without its HEAD", ["repository", "checkout"]],
  ];
  let asked = 0;
  let held = 0;
  for (const kinds of KINDS.flatMap((a) => KINDS.flatMap((b) => KINDS.map((c) => [a, b, c] as const)))) {
    const base = `nest-${kinds.map((k) => k.slice(0, 5)).join("-")}`;
    const at = ["a", "a/b", "a/b/c"].map((f) => realpathSync.native(folder(join(base, f))));
    /** The file each level's repository needs, by what can happen to it. */
    const files = at.map((dir, i) => {
      const dot = join(dir, ".git");
      if (kinds[i] === "registered") assert.ok(s.projects.register(dir).ok);
      if (kinds[i] === "repository") gitFolder(dot);
      if (kinds[i] !== "checkout") return { dot, head: join(dot, "HEAD") };
      const kept = join(folder(base), `git-${i}`);
      gitFolder(kept);
      writeFileSync(dot, `gitdir: ${kept}\n`);
      return { dot, head: join(kept, "HEAD") };
    });
    const damages: Array<Array<string | null>> = [[null, null, null]];
    for (const [how, which] of HOW) {
      const hit = kinds.map((k) => (which.includes(k) ? how : null));
      for (const [i, h] of hit.entries()) if (h) damages.push(hit.map((_, j) => (i === j ? h : null)));
      if (hit.filter(Boolean).length > 1) damages.push(hit);
    }
    for (const [own, kind] of kinds.entries()) {
      if (kind === "neither") continue;
      const project = at[own]!;
      s.alpha.sessions.n1 = project;
      s.claims.setSettings(project, { mode: "ask", team: "ask" });
      const leader = (await s.claims.designate(project, "alpha:n1", "leader-2")).designation;
      const run = s.runs.start(project, { goal: "One of three.", leader, turnLimit: 5 });
      // A turn counted at the project's own folder is no evidence for a project inside it.
      assert.equal(asks(s, project, `msg-${run.id}`), "goes");
      assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
      s.runs.pause(run.id);
      for (const damaged of damages) {
        const mend = damaged.map((how, i) => {
          if (!how) return () => {};
          const { dot, head } = files[i]!;
          const path = how === "without its HEAD" ? head : dot;
          renameSync(path, `${path}-away`);
          if (how === "empty") writeFileSync(path, "");
          return () => (rmSync(path, { force: true }), renameSync(`${path}-away`, path));
        });
        /** Registered, or with a .git the rest of the app takes for a repository, also a damaged one; or the run's own. */
        const project = (i: number) => kinds[i] === "registered" || (kinds[i] !== "neither" && (!damaged[i] || damaged[i] === "without its HEAD")) || i === own;
        for (const [level, dir] of at.entries())
          for (const f of [dir, join(dir, "src")]) {
            const nearest = [2, 1, 0].find((i) => i <= level && project(i));
            const said = `${kinds.join(" > ")}, ${JSON.stringify(damaged)}, a run in ${"abc"[own]}: ${f.slice(root.length)}`;
            const says = asks(s, folder(f.slice(realpathSync.native(root).length)));
            assert.equal(says !== "goes", nearest === own, `${said}: ${says}`);
            asked++;
            if (says !== "goes") held++;
          }
        for (const put of mend.reverse()) put();
      }
      s.runs.stop(run.id);
    }
    for (const dir of at) s.projects.unregister(dir);
  }
  assert.ok(asked > 3000 && held > 1000, `${asked} asked, ${held} held`);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_turns"), s.count("SELECT COUNT(*) AS n FROM team_runs"), "nothing else was counted");
});

test("a damaged worktree inside another project is held by its own repository's run, and by a run around it only where the rest of the app places it", async () => {
  for (const kind of ["registered", "a repository"] as const) {
    const s = setup();
    const at = `trees-${++linkedRepos}`;
    // outer > inner > tree, a worktree of the repository beside outer, or of outer itself; and holder, a worktree of
    // that repository, with a registered folder in it that has a checkout of its own.
    const [outer, inner, repo] = ["outer", "outer/inner", "repo"].map((f) => realpathSync.native(folder(join(at, f)))) as [string, string, string];
    gitFolder(join(outer, ".git"));
    if (kind === "registered") assert.ok(s.projects.register(inner).ok);
    else gitFolder(join(inner, ".git"));
    const theirs = worktree(join(at, "repo"), join(at, "outer", "inner", "theirs"), "theirs");
    const outers = worktree(join(at, "outer"), join(at, "outer", "inner", "outers"), "outers");
    const holder = worktree(join(at, "repo"), join(at, "holder"), "holder");
    const own = realpathSync.native(folder(join(at, "holder", "own")));
    assert.ok(s.projects.register(own).ok);
    const { checkout } = separateRepo(`separate-${++linkedRepos}`, folder(join(at, "holder", "own", "checkout")));
    let paused = "";
    const leaders: Record<string, string> = {};
    /** Which of these projects' runs hold a session in the folder, each asked with its run the only one, and paused. */
    const holders = async (f: string, projects: string[], mend: () => void, damaged: () => () => void) => {
      const found: string[] = [];
      for (const project of projects) {
        if (project !== paused) {
          mend();
          if (paused) s.runs.stop(s.runs.openRun(paused)!.id);
          s.alpha.sessions.n1 = project;
          s.claims.setSettings(project, { mode: "ask", team: "ask" });
          leaders[project] ??= (await s.claims.designate(project, "alpha:n1", "leader-2")).designation;
          const run = s.runs.start(project, { goal: "One of them.", leader: leaders[project], turnLimit: 50 });
          assert.equal(asks(s, project, `msg-${run.id}`), "goes");
          s.runs.pause(run.id);
          paused = project;
          mend = damaged();
        }
        if (asks(s, f) !== "goes") found.push(project);
      }
      mend();
      return found.sort();
    };
    const all = [outer, inner, repo, own];
    for (const [file, said, content] of DAMAGED)
      for (const [tree, its] of [
        [theirs, repo],
        [outers, outer],
      ] as const) {
        const f = realpathSync.native(tree.folder);
        const damaged = () => damage(tree[file], content);
        const mend = damaged();
        const placed = s.projects.placeUncached(f)?.project?.id;
        const expected = [...new Set([its, placed])].filter((p) => all.includes(p!)).sort();
        assert.deepEqual(await holders(f, all, mend, damaged), expected, `${kind}: a worktree of ${its}, ${file} ${said}, placed in ${placed}`);
      }
    // The repository's list names the worktree around it, and its own project is nearer.
    for (const content of ["locked", "", null]) {
      const damaged = () => damage(join(checkout, ".git"), () => content);
      assert.deepEqual(await holders(checkout, all, damaged(), damaged), [own], `${kind}: ${content}`);
    }
  }
});

test("a folder that doesn't answer is claimed by the registered folder nearest to it, and by none around that", async () => {
  let failing = false;
  const s = setup({ lookupsFail: () => failing });
  const [outer, inner, repo] = ["silent", "silent/inner", "silent-repo"].map((f) => realpathSync.native(folder(f))) as [string, string, string];
  // A repository's worktree, by its own list, with a registered folder in it.
  const around = worktree("silent-repo", "silent-tree", "around");
  const within = realpathSync.native(folder("silent-tree/within"));
  for (const f of [outer, inner, within]) assert.ok(s.projects.register(f).ok);
  const src = folder("silent/inner/src");
  const unplaced = TEAM_REFUSALS.unplaced;
  for (const [project, expected] of [
    [outer, ["goes", unplaced, "goes", "goes"]],
    [inner, [unplaced, "goes", "goes", "goes"]],
    [repo, ["goes", "goes", "goes", unplaced]],
    [within, ["goes", "goes", unplaced, "goes"]],
  ] as const) {
    s.alpha.sessions.n1 = project;
    s.claims.setSettings(project, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(project, "alpha:n1", "leader-2")).designation;
    const run = s.runs.start(project, { goal: "One of two.", leader, turnLimit: 5 });
    assert.equal(asks(s, project, `msg-${run.id}`), "goes");
    s.runs.pause(run.id);
    failing = true;
    assert.deepEqual(
      [src.toUpperCase(), outer, join(within, "src"), join(around.folder, "src")].map((f) => asks(s, f)),
      expected,
      project,
    );
    failing = false;
    s.runs.stop(run.id);
  }
});

test("a folder reached through a link is in the project the link leads to, also when a checkout there can't be read", async () => {
  const s = setup();
  const [from, into] = ["link-from/some/way/down", "link-into"].map((f) => realpathSync.native(folder(f))) as [string, string];
  for (const f of [from, into]) assert.ok(s.projects.register(f).ok);
  const { checkout } = separateRepo(`separate-${++linkedRepos}`, folder("link-into/checkout"));
  writeFileSync(join(checkout, ".git"), "");
  symlinkSync(into, join(from, "link"), "junction");
  const through = join(from, "link", "checkout");
  assert.equal(s.projects.placeUncached(through)?.project?.id, into);
  for (const project of [from, into]) {
    s.alpha.sessions.n1 = project;
    s.claims.setSettings(project, { mode: "ask", team: "ask" });
    const leader = (await s.claims.designate(project, "alpha:n1", "leader-2")).designation;
    const run = s.runs.start(project, { goal: "One of two.", leader, turnLimit: 5 });
    s.runs.pause(run.id);
    assert.equal(asks(s, through), project === into ? TEAM_REFUSALS.runPaused : "goes", project);
    s.runs.stop(run.id);
  }
});

test("registering and unregistering a folder writes nothing for Team, unless a run is open there", async () => {
  const s = setup();
  const nested = realpathSync.native(folder("unregistered"));
  const kept = () => s.count("SELECT COUNT(*) AS n FROM agent_projects_unregistered");
  const again = () => (assert.ok(s.projects.register(nested).ok), assert.equal(s.projects.unregister(nested), true));
  again();
  assert.equal(kept(), 0, "Team off everywhere");
  const other = await s.started();
  again();
  assert.equal(kept(), 0, "a run in another project");
  s.projects.register(nested);
  s.alpha.sessions.n1 = nested;
  s.claims.setSettings(nested, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(nested, "alpha:n1", "leader-2")).designation;
  again();
  assert.equal(kept(), 0, "Team on there, and no run");
  s.projects.register(nested);
  const run = s.runs.start(nested, { goal: "In it.", leader, turnLimit: 5 });
  assert.equal(s.projects.unregister(nested), true);
  assert.equal(kept(), 1, "a run is open there");
  s.projects.register(nested);
  assert.equal(kept(), 0);
  s.runs.pause(run.id);
  assert.equal(s.projects.unregister(nested), true);
  assert.equal(kept(), 1, "paused is open too");
  s.projects.register(nested);
  s.runs.stop(run.id);
  again();
  assert.equal(kept(), 0, "it has ended");
  s.runs.stop(other.run.id);
});

// ---- the review of 23 December (round 11): a path counts by where it leads, and a message goes where it was allowed ----

/** A link to a folder, of either kind; false when this account may not make one (a symbolic link needs a right). */
function linkTo(target: string, at: string, kind: "junction" | "dir"): boolean {
  try {
    symlinkSync(target, at, kind);
    return true;
  } catch (error) {
    if (kind === "dir" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}

test("a run in one project doesn't hold a delivery through a link in it to another, and the other's run does: before, during, paused, at its limit and after", async () => {
  for (const kind of ["junction", "dir"] as const) {
    const s = setup({ policy: { sendsPerMinute: 60 } });
    const at = `linked-to-${++linkedRepos}`;
    const [A, B] = ["a", "b"].map((f) => realpathSync.native(folder(join(at, f)))) as [string, string];
    for (const f of [A, B]) assert.ok(s.projects.register(f).ok);
    const through = join(A, "link");
    if (!linkTo(B, through, kind)) continue;
    Object.assign(s.alpha.sessions, { p1: A, q1: B, l1: through });
    Object.assign(s.beta.sessions, { p2: A, l2: through });
    const [toP2, toL2] = ["p2", "l2"].map((sessionId) => ({ agent: "beta", sessionId })) as [typeof toA1, typeof toA1];
    const goes = async (when: string) => {
      for (const from of [who("alpha", "q1", B), who("alpha", "l1", through)])
        assert.equal((await s.send(from, toL2, when)).state, "queued", `${kind}: ${when}`);
    };
    await goes("before");
    const start = async (project: string, session: string, turnLimit: number) => {
      s.claims.setSettings(project, { mode: "ask", team: "ask" });
      const leader = (await s.claims.designate(project, `alpha:${session}`, "leader-2")).designation;
      return s.runs.start(project, { goal: "One of two.", leader, turnLimit });
    };
    const run = await start(A, "p1", 1);
    await goes("running");
    assert.equal((await s.send(who("alpha", "p1", A), toP2, "the only turn")).state, "queued");
    await goes("at its limit");
    s.runs.pause(run.id);
    await goes("paused");
    assert.equal(s.runs.run(run.id)!.turnsUsed, 1);
    const its = await start(B, "q1", 2);
    await goes("counted by the run where the link leads");
    assert.equal(s.runs.run(its.id)!.turnsUsed, 2);
    assert.equal((await s.send(who("alpha", "q1", B), toL2, "one too many")).reason, TEAM_REFUSALS.turnLimit, kind);
    s.runs.stop(its.id);
    s.runs.stop(run.id);
    await goes("after");
  }
});

test("links into and out of each of three folders, one inside another: a folder is where its path leads, whatever is damaged there", async () => {
  let failing = false;
  const s = setup({ lookupsFail: () => failing });
  let asked = 0;
  for (const kind of ["junction", "dir"] as const)
    for (const what of ["registered", "a repository"] as const) {
      const base = `links-${kind}-${what === "registered" ? "r" : "g"}`;
      // a > b > c, and beside them "out", a project of its own, and "plain", which is in none. A checkout in each of the
      // four can't be read, so that only what is around it says whose it is.
      const levels = ["a", "a/b", "a/b/c", "out"].map((f) => realpathSync.native(folder(join(base, f))));
      const plain = realpathSync.native(folder(join(base, "plain")));
      for (const dir of levels) {
        if (what === "registered") assert.ok(s.projects.register(dir).ok);
        else gitFolder(join(dir, ".git"));
        mkdirSync(join(dir, "unread"));
        writeFileSync(join(dir, "unread", ".git"), "");
      }
      /** Each folder a session may be listed in, and the project it is in. */
      const places: Array<[string, string | null]> = [];
      const link = (target: string, at: string) => linkTo(target, at, kind);
      if (!link(plain, join(plain, "..", "try"))) continue;
      for (const [i, dir] of levels.entries()) {
        for (const [j, to] of levels.entries()) {
          if (i === j) continue;
          assert.ok(link(to, join(dir, `to-${j}`)));
          for (const below of ["", "unread"]) places.push([join(dir, `to-${j}`, below), to]);
          // A link to a link.
          assert.ok(link(join(dir, `to-${j}`), join(dir, `twice-${j}`)));
          places.push([join(dir, `twice-${j}`, "unread"), to]);
        }
        assert.ok(link(dir, join(plain, `in-${i}`)));
        for (const below of ["", "unread"]) places.push([join(plain, `in-${i}`, below), dir]);
        assert.ok(link(plain, join(dir, "to-plain")));
        places.push([join(dir, "to-plain"), null], [join(dir, "unread"), dir]);
      }
      for (const project of levels) {
        s.alpha.sessions.n1 = project;
        s.claims.setSettings(project, { mode: "ask", team: "ask" });
        const leader = (await s.claims.designate(project, "alpha:n1", "leader-2")).designation;
        const run = s.runs.start(project, { goal: "One of four.", leader, turnLimit: 5 });
        assert.equal(asks(s, project, `msg-${run.id}`), "goes");
        s.runs.pause(run.id);
        // The links are followed as they are written when nothing there answers.
        for (const silent of [false, true]) {
          failing = silent;
          for (const [f, its] of places) {
            const says = asks(s, f);
            assert.equal(says !== "goes", its === project, `${kind}, ${what}, ${silent ? "silent, " : ""}a run in ${project}: ${f}: ${says}`);
            asked++;
          }
        }
        failing = false;
        s.runs.stop(run.id);
      }
    }
  assert.ok(asked > 500, String(asked));
});

test("a turn counted through a link was counted where the link led: the link changed since, or its target silent", async () => {
  let failing = false;
  const s = setup({ lookupsFail: () => failing });
  const [A, B, C] = ["turns-a", "turns-b", "turns-c"].map((f) => realpathSync.native(folder(f))) as [string, string, string];
  assert.ok(s.projects.register(B).ok);
  const link = join(A, "link");
  symlinkSync(B, link, "junction");
  s.alpha.sessions.n1 = B;
  s.claims.setSettings(B, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(B, "alpha:n1", "leader-2")).designation;
  const run = s.runs.start(B, { goal: "Where the link leads.", leader, turnLimit: 5 });
  assert.equal(asks(s, link, "msg-through"), "goes");
  s.runs.pause(run.id);
  failing = true;
  assert.equal(asks(s, link), TEAM_REFUSALS.unplaced);
  failing = false;
  rmSync(link);
  symlinkSync(C, link, "junction");
  assert.equal(asks(s, link), "goes", "it leads elsewhere now");
  // The project's own folder is a link to another now, as after a move: it isn't a folder of that project any more.
  assert.ok(s.projects.register(C).ok);
  renameSync(B, `${B}-moved`);
  symlinkSync(C, B, "junction");
  mkdirSync(join(C, "unread"));
  writeFileSync(join(C, "unread", ".git"), "");
  for (const f of [C, join(C, "unread"), join(B, "unread")]) assert.equal(asks(s, f), "goes", f);
});

test("a repository moved elsewhere with a link left in its place is another project now, as for the rest of the app", async () => {
  const s = besideARun();
  const run = await s.startedThere(5);
  assert.equal((await s.send(s.Z1, s.toZ2, "counted")).state, "queued");
  s.runs.pause(run.id);
  const tree = realpathSync.native(s.tree.folder);
  assert.equal(asks(s, tree), TEAM_REFUSALS.runPaused);
  const moved = `${s.busy}-moved`;
  renameSync(s.busy, moved);
  symlinkSync(moved, s.busy, "junction");
  assert.equal(s.projects.placeUncached(tree)?.project?.id, moved);
  for (const f of [tree, s.busy, moved]) assert.equal(asks(s, f), "goes", f);
  const mend = damage(s.tree.pointer, () => "");
  assert.equal(asks(s, tree), "goes", "nor when its worktree can't be read");
  mend();
  rmSync(s.busy);
  renameSync(moved, s.busy);
  assert.equal(asks(s, tree), TEAM_REFUSALS.runPaused);
});

test("a session that moves while a message waits: with a run where it is now nothing is sent and no turn is used; with none, main decides", async () => {
  const included = { source: "subscription", paidFallback: false } as const;
  const WAITS = ["the billing check", "the client's own preparation", "the start of the handoff", "the owner's approval", "a reply's turn to go"] as const;
  let checked = 0;
  for (const during of WAITS)
    for (const mover of ["recipient", "sender"] as const)
      for (const permitted of [false, true])
        for (const runs of ["none", "where it was", "where it goes", "both"] as const) {
          let wait: Promise<void> | null = null;
          const s = setup({
            policy: { firstContactApproval: during === "the owner's approval", sendsPerMinute: 60 },
            ...(during === "the billing check" ? { betaProof: async () => (await wait, included) } : {}),
          });
          const said = `${during}, the ${mover} moves, ${permitted ? "permitted" : "not permitted"}, runs: ${runs}`;
          for (const agent of [s.alpha, s.beta]) agent.integration.sessions!.folderNow = (id) => agent.sessions[id] ?? null;
          if (permitted)
            for (const [from, to] of [
              [s.ids.P1, s.ids.P2],
              [s.ids.P2, s.ids.P1],
            ] as const)
              s.projects.allow(from, to);
          // Everyone starts in project two and one of them ends in project one. The run is where the recipient is.
          Object.assign(s.alpha.sessions, { m1: P2, l1: P1, l2: P2 });
          Object.assign(s.beta.sessions, { m2: P2 });
          const started: Record<string, string> = {};
          const start = async (project: string, leaderIs: string) => {
            s.claims.setSettings(project, { mode: "ask", team: "ask" });
            const leader = (await s.claims.designate(project, leaderIs, "leader-2")).designation;
            started[project] = s.runs.start(project, { goal: "g", leader, turnLimit: 5 }).id;
          };
          if (runs === "where it goes" || runs === "both") await start(s.ids.P1, "alpha:l1");
          if (runs === "where it was" || runs === "both") await start(s.ids.P2, "alpha:l2");
          const M1 = who("alpha", "m1", P2);
          const toM2 = { agent: "beta", sessionId: "m2" };
          const g = gate();
          const move = () => {
            if (mover === "recipient") s.beta.sessions.m2 = P1;
            else s.alpha.sessions.m1 = P1;
          };
          let sending: ReturnType<typeof s.send>;
          if (during === "the start of the handoff") {
            s.messenger.on("message", (e: MessageEvent) => e.type === "accepted" && move());
            sending = s.send(M1, toM2, said);
          } else if (during === "the owner's approval") {
            const held = await s.send(M1, toM2, said);
            assert.equal(held.state, "held", said);
            s.beta.state.preparing = g.promise;
            sending = s.messenger.approve(held.id!);
          } else if (during === "a reply's turn to go") {
            // m2 asked m1 before, and m1's answer waits for get_replies until m2's turn is over.
            const request = await s.send(who("beta", "m2", P2), { agent: "alpha", sessionId: "m1" }, "question", { replyDelivery: "pull" });
            assert.equal(request.state, "queued", said);
            s.seen(s.alpha, request.id!);
            s.beta.state.turn.m2 = true;
            const reply = await s.send(M1, null, said, { replyTo: request.id! });
            assert.equal(reply.state, "retrievable", said);
            s.beta.state.turn.m2 = false;
            s.beta.state.preparing = g.promise;
            sending = s.messenger.followPulls().then(() => {
              const m = s.messenger.journal.get(reply.id!)!;
              return { id: m.id, state: m.state, reason: m.reason ?? undefined };
            });
          } else {
            if (during === "the billing check") wait = g.promise;
            else s.beta.state.preparing = g.promise;
            sending = s.send(M1, toM2, said);
          }
          await new Promise((r) => setTimeout(r, 5));
          const used = () => [s.ids.P1, s.ids.P2].map((p) => (started[p] ? s.runs.run(started[p]!)!.turnsUsed : 0));
          const before = during === "a reply's turn to go" && started[s.ids.P2] ? 1 : 0; // the question's own turn
          const reserved = started[s.ids.P2] ? 1 : 0;
          if (during !== "the start of the handoff") {
            assert.deepEqual(used(), [0, before + reserved], `${said}: reserved where it was allowed`);
            move();
          }
          g.open();
          const result = await sending;
          // A run has a say where the recipient is at the handoff.
          const say = started[mover === "recipient" ? s.ids.P1 : s.ids.P2] !== undefined;
          if (say) {
            const reason = mover === "recipient" ? TEAM_REFUSALS.recipientMoved : TEAM_REFUSALS.senderMoved;
            assert.deepEqual([result.state, result.reason, s.beta.dispatched.length], ["failed", reason, 0], said);
            assert.deepEqual(used(), [0, before], said);
          } else {
            assert.deepEqual([result.state, s.beta.dispatched.length], ["queued", 1], said);
            assert.deepEqual(used(), [0, before + reserved], said);
          }
          checked++;
        }
  assert.equal(checked, 80);
});

test("a move inside one project is no move, an ended sender keeps its place, and one whose project can't be read isn't taken for either", async () => {
  const s = linkedRepo({ policy: { sendsPerMinute: 60 } });
  const run = await s.startedHere(10);
  let sender: string | null | undefined = s.w2.folder;
  s.alpha.integration.sessions!.folderNow = () => sender;
  s.beta.integration.sessions!.folderNow = (id) => s.beta.sessions[id] ?? null;
  /** Sent from the repository to its worktree w1, and `meanwhile` while the client prepares. */
  const sent = async (meanwhile: () => void) => {
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.R1, s.toW1, "waiting");
    await new Promise((r) => setTimeout(r, 5));
    meanwhile();
    g.open();
    const { state, reason } = await sending;
    s.beta.sessions.w1 = s.w1.folder;
    return state === "queued" ? "queued" : reason;
  };
  // From the repository to its worktree and to a folder in it.
  assert.equal(await sent(() => {}), "queued");
  assert.equal(await sent(() => (s.beta.sessions.w1 = s.project)), "queued");
  sender = undefined;
  assert.equal(await sent(() => {}), "queued", "ended, or not told now");
  sender = s.w2.folder;
  const used = s.runs.run(run.id)!.turnsUsed;
  assert.equal(used, 3);
  let mend = () => {};
  assert.equal(await sent(() => (mend = locked(s.w2.pointer))), TEAM_REFUSALS.senderUnplaced);
  mend();
  sender = null;
  assert.equal(await sent(() => {}), TEAM_REFUSALS.senderMoved, "in no folder");
  assert.equal(s.runs.run(run.id)!.turnsUsed, used);
});

// ---- the review of 23 December (round 7): a held reply's text is deleted on time ----

const DAY = 24 * 60 * 60_000;

/** a1 asked b2 and its answer waits for get_replies, in a project with a run; the content is kept for one day. */
async function waitingReply(opts: Parameters<typeof setup>[0] = {}) {
  const s = setup({ ...opts, policy: { contentRetentionDays: 1, ...opts.policy } });
  const run = opts.team === false ? null : (await s.started(5)).run;
  s.alpha.state.turn.a1 = true;
  const request = await s.send(A1, toB2, "question", { replyDelivery: "pull" });
  s.seen(s.beta, request.id!);
  const reply = await s.send(B2, null, "answer", { replyTo: request.id! });
  assert.equal(reply.state, "retrievable");
  s.alpha.state.turn.a1 = false;
  const row = () => s.messenger.journal.get(reply.id!)!;
  const late = row().createdAt + DAY;
  const expired = () => {
    assert.deepEqual([row().state, row().text, row().reason], ["expired", null, "The reply reached the content retention limit."]);
    assert.equal(s.alpha.dispatched.length, 0, "nothing was handed over");
  };
  return { ...s, run: run!, request, reply, row, late, expired };
}

test("a reply a pause held back is never sent after its text was due to be deleted: at the next pass, at any later one, and by get_replies", async () => {
  // Paused, refused at a pass, past its time, and resumed before the next pass.
  const s = await waitingReply();
  s.runs.pause(s.run.id);
  assert.equal(await s.messenger.followPulls(), 0);
  assert.deepEqual([s.row().state, s.row().text], ["retrievable", "answer"]);
  s.runs.resume(s.run.id);
  assert.equal(await s.messenger.followPulls(s.late), 1);
  s.expired();
  assert.equal(s.runs.run(s.run.id)!.turnsUsed, 1);

  // No pass happened while it was paused.
  const unseen = await waitingReply();
  unseen.runs.pause(unseen.run.id);
  unseen.runs.resume(unseen.run.id);
  assert.equal(await unseen.messenger.followPulls(unseen.late), 1);
  unseen.expired();

  // Pause all, with no run; its requester is in a turn again when the time comes, or collects it then.
  for (const how of ["a pass", "get_replies"] as const) {
    const all = await waitingReply();
    all.runs.stop(all.run.id);
    all.runs.pauseAll();
    assert.equal(await all.messenger.followPulls(), 0);
    all.runs.resumeAll();
    all.alpha.state.turn.a1 = true;
    if (how === "a pass") assert.equal(await all.messenger.followPulls(all.late), 1);
    else assert.deepEqual((await all.messenger.getReplies({ caller: A1, messageId: all.request.id }, all.late)).replies, []);
    all.expired();
  }

  // In time, a reply that was held back is sent or collected as ever, and says nothing of the pause any more.
  for (const how of ["a pass", "get_replies"] as const) {
    const ok = await waitingReply();
    ok.runs.pause(ok.run.id);
    await ok.messenger.followPulls();
    ok.runs.resume(ok.run.id);
    if (how === "a pass") assert.equal(await ok.messenger.followPulls(ok.late - 1), 1);
    else assert.equal((await ok.messenger.getReplies({ caller: A1, messageId: ok.request.id }, ok.late - 1)).replies[0]!.state, "retrieved");
    assert.deepEqual([ok.row().state, ok.row().reason], [how === "a pass" ? "queued" : "retrieved", null]);
  }
});

test("nor when its time comes while it waits for its client: the last look stops it, deletes the text and gives the turn back", async (t) => {
  for (const how of ["held back before", "never held back", "held back by Pause all, with no run"] as const) {
    const s = await waitingReply();
    const inRun = how !== "held back by Pause all, with no run";
    if (!inRun) s.runs.stop(s.run.id);
    if (how !== "never held back") {
      s.runs.pauseAll();
      await s.messenger.followPulls();
      s.runs.resumeAll();
    }
    const g = gate();
    s.alpha.state.preparing = g.promise;
    const passing = s.messenger.followPulls();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([s.row().state, s.runs.run(s.run.id)!.turnsUsed], ["accepted", inRun ? 2 : 1], how);
    t.mock.timers.enable({ apis: ["Date"], now: s.late });
    g.open();
    await passing;
    t.mock.timers.reset();
    s.expired();
    assert.deepEqual([s.runs.run(s.run.id)!.turnsUsed, s.turns()[s.reply.id!]], [1, inRun ? "returned" : undefined], how);
  }
});

test("with no run and nothing paused, a waiting reply is sent whenever main would send it, also late", async () => {
  // main (4a9d09b) checks the deadline only for a client whose native delivery is blocked. That is not Team's to change.
  for (const kind of ["no-team-limiter", "run-ended"] as const) {
    const s = await waitingReply({ team: kind !== "no-team-limiter" });
    if (kind === "run-ended") s.runs.stop(s.run.id);
    assert.equal(await s.messenger.followPulls(s.late), 1);
    assert.deepEqual([s.row().state, s.row().reason, s.alpha.dispatched.length], ["queued", null, 1], kind);
  }
});

test("a held message approved while the recipient's project can't be read stays held; a waiting reply keeps waiting", async () => {
  const s = linkedRepo({ policy: { firstContactApproval: true } });
  const run = await s.startedHere();
  const held = await s.send(s.R1, s.toW1, "first contact");
  assert.equal(held.state, "held");
  let release = locked(s.w1.pointer);
  const kept = await s.messenger.approve(held.id!);
  assert.deepEqual([kept.state, kept.reason, s.runs.run(run.id)!.turnsUsed], ["held", TEAM_REFUSALS.unplaced, 0]);
  release();
  assert.equal((await s.messenger.approve(held.id!)).state, "queued");
  assert.equal(s.runs.run(run.id)!.turnsUsed, 1);

  // w1 asks, the answer waits for get_replies, and w1's folder can't be read when it would go as a message.
  s.beta.state.turn.w1 = true;
  const W1 = who("beta", "w1", s.w1.folder);
  const asked = await s.send(W1, { agent: "alpha", sessionId: "r1" }, "a question", { replyDelivery: "pull" });
  s.seen(s.alpha, asked.id!);
  const reply = await s.send(s.R1, null, "an answer", { replyTo: asked.id! });
  assert.equal(reply.state, "retrievable");
  s.beta.state.turn.w1 = false;
  const used = s.runs.run(run.id)!.turnsUsed;
  release = locked(s.w1.pointer);
  assert.equal(await s.messenger.followPulls(), 0);
  assert.deepEqual([s.messenger.journal.get(reply.id!)!.state, s.runs.run(run.id)!.turnsUsed], ["retrievable", used]);
  release();
  assert.equal(await s.messenger.followPulls(), 1);
  assert.deepEqual([s.messenger.journal.get(reply.id!)!.state, s.runs.run(run.id)!.turnsUsed], ["queued", used + 1]);
});

test("one answer for the Team rules' question of where a folder is: its project, none, or that it couldn't be read", () => {
  const s = linkedRepo();
  const { projects, w1, w2, project } = s;
  assert.deepEqual([projects.projectNow(w1.folder), projects.projectNow(w2.folder), projects.projectNow(P1)], [project, project, s.ids.P1]);
  // None: no folder at all, or a folder that was read and is in no project.
  assert.deepEqual([projects.projectNow(null), projects.projectNow(folder("nowhere"))], [null, null]);
  // Not read: either git file, a pointer that names nothing, and a folder that doesn't answer.
  for (const file of [w1.pointer, w1.commondir, w2.pointer, w2.commondir]) {
    const release = locked(file);
    assert.equal(projects.projectNow(file.startsWith(w2.folder) || file === w2.commondir ? w2.folder : w1.folder), undefined, file);
    release();
  }
  writeFileSync(w1.pointer, `gitdir: ${join(root, "gone")}\n`);
  assert.equal(projects.projectNow(w1.folder), undefined, "a broken pointer");
  assert.equal(projects.projectNow(join(root, "not-there")), undefined);
  const denied = new Projects(s.db, {
    isDir: () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    },
  });
  assert.equal(denied.projectNow(w2.folder), undefined, "whether there is a .git can't be told");
  // It neither uses nor leaves anything in the memory messaging's guards decide by.
  s.forget();
  assert.equal(projects.place(w2.folder)?.project?.id, project);
  const release = locked(w2.pointer);
  assert.deepEqual([projects.projectNow(w2.folder), projects.place(w2.folder)?.project?.id], [undefined, project]);
  release();
});

/**
 * What `main` did (commit 4a9d09b, its own src/, the same real files really locked) with worktrees whose git files
 * can't be read, or say nothing. Some of it isn't what the Team rules would do; with no run open it is not theirs to
 * change.
 */
const UNREADABLE_BEFORE_TEAM = {
  out: [
    ["read", "queued", null],
    ["unreadable, still remembered", "queued", null],
    ["unreadable", "denied", "That session isn't one this session can reach."],
    ["nested, read", "denied", "That session isn't one this session can reach."],
    ["nested, unreadable", "queued", null],
    ["unreadable since the decision", "queued", null],
    ["its repository unreadable", "denied", "That session isn't one this session can reach."],
    ["its repository blank", "denied", "That session isn't one this session can reach."],
  ],
  events: ["accepted", "queued", "accepted", "queued", "denied", "denied", "accepted", "queued", "accepted", "queued", "denied", "denied"],
  dispatched: ["w1", "w1", "w2", "w1"],
  audit: [
    ["send", "denied", "project-authorization: This project isn't allowed to message the recipient's project."],
    ["send", "denied", "project-authorization: This project isn't allowed to message the recipient's project."],
    ["send", "accepted", null],
    ["send", "accepted", null],
    ["send", "denied", "project-authorization: This project isn't allowed to message the recipient's project."],
    ["send", "denied", "project-authorization: The recipient isn't in a project."],
    ["send", "accepted", null],
    ["send", "accepted", null],
  ],
};

test("with Team off, or on and no run, a project that can't be read is decided exactly as before Team, and never read for Team", async () => {
  for (const kind of ["no-team-limiter", "off", "on-no-run", "run-ended"] as const) {
    const s = linkedRepo({ team: kind !== "no-team-limiter" });
    if (kind === "on-no-run" || kind === "run-ended") {
      const run = await s.startedHere(1);
      if (kind === "on-no-run") s.runs.stop(run.id);
      else s.claims.setSettings(s.project, { team: "off" });
    }
    let asked = 0;
    const reading = s.projects.whereNow.bind(s.projects);
    s.projects.whereNow = (f) => (asked++, reading(f));
    const out: unknown[] = [];
    const note = (what: string, r: { state: string; reason?: string }) => out.push([what, r.state, r.reason ?? null]);
    note("read", await s.send(s.R1, s.toW1, "1"));
    let release = locked(s.w1.pointer);
    note("unreadable, still remembered", await s.send(s.R1, s.toW1, "2"));
    s.forget();
    note("unreadable", await s.send(s.R1, s.toW1, "3"));
    release();
    s.forget();
    note("nested, read", await s.send(s.E1, s.toW2, "4"));
    release = locked(s.w2.pointer);
    s.forget();
    note("nested, unreadable", await s.send(s.E1, s.toW2, "5"));
    release();
    s.forget();
    const g = gate();
    s.beta.state.preparing = g.promise;
    const sending = s.send(s.R1, s.toW1, "6");
    await new Promise((r) => setTimeout(r, 20));
    release = locked(s.w1.pointer);
    s.forget();
    g.open();
    note("unreadable since the decision", await sending);
    release();
    s.forget();
    s.beta.state.preparing = null;
    release = locked(s.w1.commondir);
    note("its repository unreadable", await s.send(s.R1, s.toW1, "7"));
    release();
    s.forget();
    writeFileSync(s.w1.commondir, "");
    note("its repository blank", await s.send(s.R1, s.toW1, "8"));
    const audit = s.messenger.audit
      .recent(50)
      .filter((e) => !e.action.startsWith("work-"))
      .map((e) => [e.action, e.outcome, e.reason ?? null]);
    const now = { out, events: s.events.map((e) => e.type), dispatched: s.beta.dispatched.map((d) => d.session), audit };
    assert.deepEqual(now, UNREADABLE_BEFORE_TEAM, kind);
    assert.deepEqual([asked, s.count("SELECT COUNT(*) AS n FROM team_turns")], [0, 0], kind);
  }
});

test("the owner names another reviewer or worker for a run's task: a changed or cleared reviewer moves the review cutoff forward, in the caller's transaction", async () => {
  const s = setup();
  const { run } = await s.started();
  const [a] = s.ws.create([{ id: "a", title: "a", objective: "Do a.", acceptance: ["works"], project: s.ids.P1 }]);
  s.ws.create([{ id: "plain", title: "plain", objective: "Not a run's.", acceptance: ["works"], project: s.ids.P1 }]);
  // What milestone 5 does on top (ending reviews) runs inside the same transaction, and sees the change.
  const told: unknown[] = [];
  let fail = false;
  const runs = new TeamRuns(s.db, {
    settings: (p) => s.claims.settings(p),
    clock: () => 500,
    reviewerChanged: (change) => {
      assert.equal(s.db.isTransaction, true);
      assert.equal(runTaskOf(s.db, change.task)?.task.reviewCutoff, change.cutoff, "the cutoff is already recorded");
      told.push(change);
      if (fail) throw new Error("milestone 5 couldn't end the reviews");
    },
    agentChanged: (change) => told.push(change),
  });
  runs.recordTask(run.id, { task: "a", key: "first", revision: a.revision, agent: "beta:b2", reviewer: "alpha:a2", needsOwner: ["plan"] });
  // One read answers everything the reservation rules need.
  assert.deepEqual(runTaskOf(s.db, "a")?.task, {
    run: run.id,
    task: "a",
    key: "first",
    revision: a.revision,
    agent: "beta:b2",
    reviewer: "alpha:a2",
    reviewCutoff: null,
    needsOwner: ["plan"],
  });

  // The same reviewer again changes nothing.
  assert.equal(runs.setReviewer("a", "alpha:a2").reviewCutoff, null);
  assert.deepEqual(told, []);
  // Another reviewer: the cutoff is the number of the change's own event in the ledger's sequence, not a time.
  const events = () =>
    (
      s.db.prepare("SELECT seq, action, outcome, actor, revision FROM work_events WHERE task = 'a' ORDER BY seq").all() as Array<{
        seq: number;
        action: string;
        outcome: string;
        actor: string;
        revision: number;
      }>
    ).map((e) => ({ ...e, seq: Number(e.seq), revision: Number(e.revision) }));
  const before = s.count("SELECT COALESCE(MAX(seq), 0) AS n FROM work_events");
  const first = runs.setReviewer("a", "alpha:a1");
  assert.equal(first.reviewer, "alpha:a1");
  assert.deepEqual(events(), [{ seq: first.reviewCutoff, action: "set-reviewer", outcome: "named", actor: '{"kind":"owner"}', revision: a.revision }]);
  assert.ok(first.reviewCutoff! > before);
  assert.deepEqual(told, [{ run: run.id, task: "a", from: "alpha:a2", to: "alpha:a1", cutoff: first.reviewCutoff }]);
  // Cleared in the same millisecond (the clock here never moves): a later event, so still forward. Naming one again too.
  const cleared = runs.setReviewer("a", null);
  const named = runs.setReviewer("a", "alpha:a2");
  assert.deepEqual([cleared.reviewer, cleared.reviewCutoff! > first.reviewCutoff!, named.reviewCutoff! > cleared.reviewCutoff!], [null, true, true]);
  assert.deepEqual(
    events().map((e) => [e.seq, e.outcome]),
    [
      [first.reviewCutoff, "named"],
      [cleared.reviewCutoff, "cleared"],
      [named.reviewCutoff, "named"],
    ],
  );
  assert.equal(told.length, 3);
  const cutoff = named.reviewCutoff!;
  // Storage: never backward, never back to none, and only ever the number of an event about this task.
  s.db.prepare("INSERT INTO work_events(at, action, outcome, actor, task) VALUES (1, 'x', 'y', '{}', 'plain')").run();
  const foreign = s.count("SELECT MAX(seq) AS n FROM work_events");
  for (const value of [cleared.reviewCutoff, first.reviewCutoff, null, foreign, foreign + 100])
    assert.throws(() => s.db.prepare("UPDATE team_run_tasks SET review_cutoff = ? WHERE task = 'a'").run(value), /only moves forward/);
  assert.throws(
    () =>
      s.db
        .prepare("INSERT INTO team_run_tasks(task, run, key, position, revision, review_cutoff, created_at) VALUES ('plain', ?, 'p', 5, 1, ?, 1)")
        .run(run.id, foreign),
    /no review cutoff/,
  );
  // What runs on top failing undoes the change with it.
  fail = true;
  assert.throws(() => runs.setReviewer("a", null), /couldn't end the reviews/);
  fail = false;
  assert.deepEqual([runs.runTaskOf("a")?.task.reviewer, runs.runTaskOf("a")?.task.reviewCutoff, events().length], ["alpha:a2", cutoff, 3]);
  // Inside a caller's own transaction it joins it: rolled back, nothing stays.
  s.db.exec("BEGIN IMMEDIATE");
  runs.setReviewer("a", null);
  s.db.exec("ROLLBACK");
  assert.equal(runs.runTaskOf("a")?.task.reviewer, "alpha:a2");

  // The worker: named, released, and no cutoff moves. A released task is reserved for nobody.
  told.length = 0;
  assert.equal(runs.setAgent("a", "beta:b2").agent, "beta:b2");
  assert.deepEqual([runs.setAgent("a", "alpha:a2").agent, runs.setAgent("a", null).agent, runs.runTaskOf("a")?.task.reviewCutoff], ["alpha:a2", null, cutoff]);
  assert.deepEqual(told, [
    { run: run.id, task: "a", from: "beta:b2", to: "alpha:a2" },
    { run: run.id, task: "a", from: "alpha:a2", to: null },
  ]);
  assert.deepEqual(
    runs
      .events(run.id)
      .filter((e) => e.action.startsWith("set-") && e.action !== "set-leader")
      .map((e) => [e.action, e.actor]),
    [
      ["set-reviewer", "owner"],
      ["set-reviewer", "owner"],
      ["set-reviewer", "owner"],
      ["set-agent", "owner"],
      ["set-agent", "owner"],
    ],
  );
  // Neither changes the task, so it is still at the approved revision.
  assert.equal(runs.approvedRunTaskOf("a")?.task.revision, a.revision);

  // Refused: a name that isn't a session, a task that isn't a run's, one that left the project, an ended run.
  for (const bad of ["nobody", "", 7, undefined, "a:b:c"])
    assert.equal(
      code(() => runs.setReviewer("a", bad)),
      "invalid",
      String(bad),
    );
  assert.equal(
    code(() => runs.setAgent("a", "no colon")),
    "invalid",
  );
  assert.equal(
    code(() => runs.setReviewer("plain", null)),
    "unknown",
  );
  const moved = edit(s.ws, "a", { project: s.ids.P2 });
  assert.equal(
    code(() => runs.setReviewer("a", null)),
    "task-moved",
  );
  assert.equal(
    code(() => runs.setAgent("a", "beta:b2")),
    "task-moved",
  );
  edit(s.ws, "a", { project: s.ids.P1, title: moved.title });
  s.runs.stop(run.id);
  assert.equal(
    code(() => runs.setReviewer("a", null)),
    "run-ended",
  );
  assert.deepEqual([runs.tasks(run.id)[0].reviewer, runs.tasks(run.id)[0].reviewCutoff], ["alpha:a2", cutoff]);
});

test("a run with tasks ends as completed when every one is done as one of its tasks, and not before", async () => {
  const s = setup();
  const { run } = await s.started();
  assert.equal(s.runs.endIfComplete(run.id), false, "a run with no tasks yet isn't complete");
  // Recorded in the plan's order, which the keys' spelling and the clock say nothing about.
  const tasks = s.ws.create(["c", "a", "b"].map((id) => ({ id, title: id, objective: `Do ${id}.`, acceptance: ["works"], project: s.ids.P1 })));
  const sameMoment = new TeamRuns(s.db, { settings: (p) => s.claims.settings(p), clock: () => 7 });
  for (const t of tasks) sameMoment.recordTask(run.id, { task: t.id, key: `k-${t.id}`, revision: t.revision });
  assert.deepEqual(
    s.runs.tasks(run.id).map((t) => t.task),
    ["c", "a", "b"],
  );
  assert.throws(() => s.db.prepare("UPDATE team_run_tasks SET position = 9 WHERE task = 'a'").run(), /stays with its run/);
  const evidence = [{ label: "check", ref: "npm run check" }];
  /** Milestone 5's completing transaction: the task's write, then the run is told. */
  const complete = (id: string, change: Partial<TaskInput> = { status: "done", evidence }) => {
    const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.ws.task(id)!;
    s.db.exec("BEGIN IMMEDIATE");
    s.ws.updateWithin({ ...input, ...change }, revision, 9);
    const told = s.runs.taskCompleted(id, revision);
    s.db.exec("COMMIT");
    return told;
  };
  assert.throws(() => s.runs.taskCompleted("a", 1), /inside the transaction/);

  // Completing a task inside the run isn't an edit that takes it out of the Team rules: the run records the new revision.
  assert.deepEqual(complete("a"), { run: run.id, ended: false });
  assert.equal(approvedRunTaskOf(s.db, "a")?.task.revision, s.ws.task("a")!.revision);
  // A write that doesn't complete the task is an edit like any other: nothing is recorded, and the engine does
  // nothing for the task by itself.
  assert.equal(complete("c", { title: "c, edited" }), null);
  assert.deepEqual([runTaskOf(s.db, "c")?.approved, approvedRunTaskOf(s.db, "c")], [false, null]);
  assert.equal(complete("c"), null, "nor is a completion from a revision the owner didn't approve");
  assert.equal(s.runs.tasks(run.id)[0].revision, tasks[0].revision);
  // Every task is done now, but one of them outside the run: the run isn't complete.
  assert.deepEqual(complete("b"), { run: run.id, ended: false });
  assert.equal(s.runs.endIfComplete(run.id), false);
  assert.equal(s.runs.run(run.id)!.state, "running");
  // The owner approves that task as it stands, and that completes the run.
  s.runs.approveTask("c", s.ws.task("c")!.revision);
  const ended = s.runs.run(run.id)!;
  assert.deepEqual([ended.state, ended.reason], ["ended", "completed"]);
  assert.deepEqual(s.runs.events(run.id).at(-1)?.actor, "engine");
  assert.equal(s.runs.endIfComplete(run.id), false);

  // The last task's own completion ends its run in that transaction.
  const t = setup();
  const next = await t.started();
  const [only] = t.ws.create([{ id: "only", title: "only", objective: "Do it.", acceptance: ["works"], project: t.ids.P1 }]);
  t.runs.recordTask(next.run.id, { task: "only", key: "only", revision: only.revision });
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = t.ws.task("only")!;
  t.db.exec("BEGIN IMMEDIATE");
  t.ws.updateWithin({ ...input, status: "done", evidence }, revision, 9);
  assert.deepEqual(t.runs.taskCompleted("only", revision), { run: next.run.id, ended: true });
  t.db.exec("COMMIT");
  assert.deepEqual([t.runs.run(next.run.id)!.state, t.runs.run(next.run.id)!.reason], ["ended", "completed"]);
});

// ---- before a wake-up ----

test("a wake-up waits while too many sessions are working or free memory is low", () => {
  assert.equal(wakeHold({ workingSessions: 0, freeMemoryMb: 8000 }), null);
  assert.equal(wakeHold({ workingSessions: 3, freeMemoryMb: 2048 }), null);
  assert.equal(wakeHold({ workingSessions: 4, freeMemoryMb: 8000 }), "sessions-working");
  assert.equal(wakeHold({ workingSessions: 0, freeMemoryMb: 2047 }), "low-memory");
  assert.equal(wakeHold({ workingSessions: 9, freeMemoryMb: 1 }), "sessions-working");
  // The owner's own limits, and readings that can't be had.
  assert.equal(wakeHold({ workingSessions: 4, freeMemoryMb: 500 }, { workingSessions: 6, freeMemoryMb: 256 }), null);
  assert.equal(wakeHold({ workingSessions: Number.NaN, freeMemoryMb: 8000 }), "sessions-working");
  assert.equal(wakeHold({ workingSessions: 0, freeMemoryMb: Number.NaN }), "low-memory");
  assert.ok(Number.isInteger(freeMemoryMb()) && freeMemoryMb() > 0);
});

// ---- upgrade and routes ----

test("upgrading a ledger from before runs keeps what it had, and starts with no run and nothing paused", () => {
  const file = join(mkdtempSync(join(tmpdir(), "ac-team-runs-upgrade-")), "ledger.db");
  const old = openDb(
    file,
    MIGRATIONS.filter((m) => m.version < RUNS.version),
  );
  assert.equal(Number((old.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), RUNS.version - 1);
  old
    .prepare(
      "INSERT INTO work_project_settings(project, mode, acceptance, offers, review_separation, review_trust, team, limits, updated_at) VALUES ('p', 'ask', 'owner', 'owner', 'session', 'corroborated', 'ask', '{}', 5)",
    )
    .run();
  old.prepare("INSERT INTO agent_exchanges(id, budget, used, state, created_at, updated_at) VALUES ('x', 6, 1, 'open', 1, 1)").run();
  assert.equal(old.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'team_runs'").get(), undefined);
  old.close();

  const db = openDb(file);
  assert.deepEqual(migrate(db), []);
  assert.equal(Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) >= RUNS.version, true);
  assert.deepEqual(
    { ...(db.prepare("SELECT mode, team, updated_at FROM work_project_settings WHERE project = 'p'").get() as object) },
    {
      mode: "ask",
      team: "ask",
      updated_at: 5,
    },
  );
  assert.deepEqual({ ...(db.prepare("SELECT used, state FROM agent_exchanges WHERE id = 'x'").get() as object) }, { used: 1, state: "open" });
  const runs = new TeamRuns(db, { settings: () => ({ mode: "ask", team: "ask" }) });
  assert.deepEqual(runs.pausedAll(), { paused: false, at: 0 });
  assert.deepEqual(runs.list(), []);
  assert.equal(runs.reconcile(), 0);
  // The setting's own decisions still write as before, with the new rules beside them.
  db.prepare("UPDATE work_project_settings SET team = 'off', updated_at = 6 WHERE project = 'p'").run();
  db.close();
});

test("the workbench routes: the owner starts, pauses, resumes, limits and stops a run and pauses everything; a refusal says why", async () => {
  const s = setup();
  s.claims.setSettings(s.ids.P1, { mode: "ask", team: "ask" });
  const leader = (await s.claims.designate(s.ids.P1, "alpha:a1", "leader-2")).designation;
  const port = await freePort();
  const server = startServer({
    db: s.db,
    engine: new Engine(s.db, []),
    requests: new Requests(),
    webDir: join(tmpdir(), "ac-team-no-web"),
    dataDir: mkdtempSync(join(tmpdir(), "ac-team-runs-http-")),
    port,
    integrations: new Integrations(),
    workingState: s.ws,
    workClaims: s.claims,
    teamRuns: s.runs,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((done) => server.once("listening", done));
  const base = `http://127.0.0.1:${port}`;
  type Answer = { ok?: boolean; error?: string; code?: string; result?: Record<string, unknown> };
  const post = async (body: unknown, init = wb()) => {
    const res = await fetch(`${base}/api/v1/working-state/runs`, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("json") ? ((await res.json()) as Answer) : {} };
  };
  try {
    const refused = await post({ action: "start", project: s.ids.P1, goal: "Ship it.", leader: "nobody" });
    assert.deepEqual([refused.status, refused.body.code], [409, "run-leader"]);
    assert.match(refused.body.error ?? "", /designated as leader/);
    const started = await post({ action: "start", project: s.ids.P1, goal: "Ship it.", leader, turnLimit: 12 });
    assert.deepEqual([started.status, started.body.result?.state, started.body.result?.turnLimit], [200, "running", 12]);
    const run = started.body.result?.id as string;
    assert.equal((await post({ action: "pause", run })).body.result?.state, "paused");
    assert.equal((await post({ action: "resume", run })).body.result?.state, "running");
    assert.equal((await post({ action: "limit", run, turnLimit: 20 })).body.result?.turnLimit, 20);
    assert.equal((await post({ action: "set-leader", run, leader })).body.result?.leader, leader);
    assert.equal((await post({ action: "pause-all" })).body.result?.paused, true);
    const read = (await (await fetch(`${base}/api/v1/working-state/runs?project=${encodeURIComponent(s.ids.P1)}`, wb())).json()) as {
      pausedAll: { paused: boolean };
      runs: Array<{ id: string; state: string; turnLimit: number; tasks: unknown[] }>;
    };
    assert.deepEqual([read.pausedAll.paused, read.runs.map((r) => [r.id, r.state, r.turnLimit, r.tasks])], [true, [[run, "running", 20, []]]]);
    assert.equal((await post({ action: "resume-all" })).body.result?.paused, false);
    assert.deepEqual([(await post({ action: "approve-task", task: "nope", revision: 1 })).status, (await post({ action: "launch" })).status], [409, 400]);
    // The approval names the revision the owner read: one that isn't current, or none, approves nothing.
    const [task] = s.ws.create([{ id: "routed", title: "Routed", objective: "Do it.", acceptance: ["works"], project: s.ids.P1 }]);
    s.runs.recordTask(run, { task: "routed", key: "routed", revision: task.revision });
    const read1 = edit(s.ws, "routed", { title: "What the owner read" });
    const unseen = edit(s.ws, "routed", { title: "Edited since" });
    const stale = await post({ action: "approve-task", task: "routed", revision: read1.revision });
    assert.deepEqual([stale.status, stale.body.code], [409, "stale-revision"]);
    const unnamed = await post({ action: "approve-task", task: "routed" });
    assert.deepEqual([unnamed.status, unnamed.body.code], [409, "invalid"]);
    assert.deepEqual([s.runs.runTaskOf("routed")?.approved, s.runs.approvedRunTaskOf("routed")], [false, null]);
    assert.equal((await post({ action: "approve-task", task: "routed", revision: unseen.revision })).body.result?.revision, unseen.revision);
    assert.equal(s.runs.approvedRunTaskOf("routed")?.task.revision, unseen.revision);
    // Naming another reviewer or worker for the task.
    const reviewer = await post({ action: "set-reviewer", task: "routed", reviewer: "alpha:a2" });
    assert.deepEqual([reviewer.status, reviewer.body.result?.reviewer, typeof reviewer.body.result?.reviewCutoff], [200, "alpha:a2", "number"]);
    assert.equal((await post({ action: "set-agent", task: "routed", agent: "beta:b2" })).body.result?.agent, "beta:b2");
    assert.equal((await post({ action: "set-agent", task: "routed", agent: null })).body.result?.agent, null);
    const unnamedReviewer = await post({ action: "set-reviewer", task: "routed" });
    assert.deepEqual([unnamedReviewer.status, unnamedReviewer.body.code], [409, "invalid"]);
    assert.equal((await post({ action: "stop", run })).body.result?.reason, "stopped");
    // Not the owner: no key, no run.
    const stranger = await post({ action: "start", project: s.ids.P1, goal: "x", leader }, {});
    assert.ok(stranger.status === 401 || stranger.status === 403, `refused without the workbench key (${stranger.status})`);
    assert.equal(s.runs.openRun(s.ids.P1), null);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

// ---- a folder's short 8.3 name is the same folder ----

/** A folder's path by its short names, as TEMP is given on some computers, or null where the volume keeps none. */
function shortName(path: string): string | null {
  if (process.platform !== "win32") return null;
  const short = execSync(`for %I in ("${path}") do @echo %~sI`, { encoding: "utf8" }).trim();
  return short.toLowerCase() === realpathSync.native(path).toLowerCase() ? null : short;
}

test("a folder is the same by its short name: a session, a registered folder, a .git file and a list of worktrees, whole, damaged, missing or silent", async (t) => {
  let silent = false;
  const s = besideARun({ lookupsFail: () => silent });
  const parts = ["repo", "tree", "a registered folder"].map((name) => folder(join(`busy-${linkedRepos}`, name)));
  const [repo, tree, plain] = parts.map((f) => realpathSync.native(f)) as [string, string, string];
  const names = parts.map(shortName);
  if (names.some((n) => !n)) return t.skip("this volume keeps no short names");
  const [shortRepo, shortTree, shortPlain] = names as [string, string, string];
  assert.ok(s.projects.register(shortPlain).ok);
  assert.ok(s.projects.registered().some((r) => r.root === plain));
  const [elsewhere, shortElsewhere] = [realpathSync.native(P2), shortName(P2)!];
  const runs = async (project: string, session: string) => {
    s.alpha.sessions.n1 = session;
    s.claims.setSettings(project, { mode: "ask", team: "ask" });
    const run = s.runs.start(project, { goal: "g", leader: (await s.claims.designate(project, "alpha:n1", "leader-2")).designation, turnLimit: 5 });
    s.runs.pause(run.id);
  };
  await runs(repo, shortRepo);
  await runs(plain, shortPlain);
  const { runPaused, unplaced } = TEAM_REFUSALS;
  /** By either name of each folder, and of one inside it, the same answer. */
  const each = (expected: [string, string, string, string], said: string) =>
    assert.deepEqual(
      [
        [repo, shortRepo, join(repo, "src"), join(shortRepo, "src")],
        [tree, shortTree, join(tree, "src"), join(shortTree, "src")],
        [plain, shortPlain, join(plain, "src"), join(shortPlain, "src")],
        [elsewhere, shortElsewhere, join(elsewhere, "src"), join(shortElsewhere, "src")],
      ].map((folders) => [...new Set(folders.map((f) => asks(s, f)))]),
      expected.map((e) => [e]),
      said,
    );
  for (const f of [repo, tree, plain, elsewhere]) mkdirSync(join(f, "src"), { recursive: true });
  const git = join(repo, ".git");
  const own = dirname(s.tree.gitdir);
  // The .git file and the list name each other by short names, by long ones, or one of each.
  for (const [pointer, listed] of [
    [own, join(tree, ".git")],
    [join(shortRepo, ".git", "worktrees", "tree"), join(tree, ".git")],
    [own, join(shortTree, ".git")],
    [join(shortRepo, ".git", "worktrees", "tree"), join(shortTree, ".git")],
  ] as const) {
    const said = `${pointer} ${listed}`;
    writeFileSync(s.tree.pointer, `gitdir: ${pointer}\n`);
    writeFileSync(s.tree.gitdir, `${listed}\n`);
    each([runPaused, runPaused, runPaused, "goes"], `whole: ${said}`);
    const mend = damage(s.tree.pointer, () => null);
    each([runPaused, unplaced, runPaused, "goes"], `the tree's .git is missing: ${said}`);
    mend();
    renameSync(git, `${git}-away`);
    each([unplaced, unplaced, runPaused, "goes"], `the repository's .git is missing: ${said}`);
    renameSync(`${git}-away`, git);
    silent = true;
    each([unplaced, unplaced, unplaced, "goes"], `nothing answers: ${said}`);
    silent = false;
  }
  // A project on record by its short name is that project too.
  const found = { project: undefined, root: undefined };
  const canonical = (p: string) => (existsSync(p) ? realpathSync.native(p) : null);
  for (const project of [repo, shortRepo])
    assert.equal(
      claims(project, join(repo, "src"), found, () => false, { canonical }),
      true,
      project,
    );
});

test("a short name that never resolved here may be any project's folder: it is refused for now, and a long one is read as it is written", async (t) => {
  let silent = false;
  const s = setup({ lookupsFail: () => silent });
  const { run } = await s.started();
  s.runs.pause(run.id);
  const [seen, unseen] = ["a folder seen before", "a folder never seen"].map((name) => folder(name)) as [string, string];
  const [shortSeen, shortUnseen] = [shortName(seen), shortName(unseen)];
  if (!shortSeen || !shortUnseen) return t.skip("this volume keeps no short names");
  assert.equal(asks(s, shortSeen), "goes");
  silent = true;
  assert.deepEqual(
    [shortSeen, realpathSync.native(unseen), shortUnseen].map((f) => asks(s, f)),
    ["goes", "goes", TEAM_REFUSALS.unplaced],
  );
  silent = false;
  assert.equal(asks(s, shortUnseen), "goes");
  s.runs.stop(run.id);
});

test("a session named by its folder's short name at one look and its long one at the next hasn't moved", async (t) => {
  const s = setup();
  const { run } = await s.started();
  const short = shortName(P1);
  if (!short) return t.skip("this volume keeps no short names");
  const g = gate();
  s.beta.state.preparing = g.promise;
  s.alpha.integration.sessions!.folderNow = () => short;
  s.beta.integration.sessions!.folderNow = () => short;
  const sending = s.send(who("alpha", "a2", realpathSync.native(P1)), toB2, "the same folder");
  g.open();
  assert.deepEqual([(await sending).state, s.runs.run(run.id)!.turnsUsed], ["queued", 1]);
});

test("an answer for a browser names a session only the desktop app shows by a stand-in, wherever it is named, and never by its id", () => {
  const answer = {
    pausedAll: { paused: false, at: 0 },
    runs: [
      {
        id: "run-1",
        goal: "Ship it with quiet:abc in mind.",
        leaderSession: "quiet:lead-1",
        tasks: [
          { task: "t-a", agent: "quiet:work-1", reviewer: "loud:rev-1" },
          { task: "t-b", agent: "quiet:work-1", reviewer: "quiet:lead-1" },
        ],
        work: [{ claim: { session: "quiet:work-1", state: "active" }, note: "Handed over to quiet:work-2, then asked loud:rev-1." }],
        counts: { "quiet:work-1": 2, "loud:rev-1": 1 },
        limit: 30,
        ended: null,
      },
    ],
  };
  // `quiet:abc` and `quiet:work-2` are named only inside sentences. The ledger knows both as sessions.
  const untold = { agents: ["quiet", "silent"], known: (key: string) => ["quiet:abc", "quiet:work-2"].includes(key) };
  const told = withoutSessionsOf(answer, untold);
  const text = JSON.stringify(told);
  // No id of such a session is left anywhere: in a field, in a sentence, or as a key.
  for (const id of ["lead-1", "work-1", "work-2", "abc"]) assert.equal(text.includes(id), false, id);
  const [run] = told.runs;
  // The same session reads the same everywhere, another reads as another, and each stand-in is one the page knows.
  assert.equal(run.tasks[0].agent, run.tasks[1].agent);
  assert.equal(run.tasks[1].reviewer, run.leaderSession);
  assert.notEqual(run.tasks[0].agent, run.leaderSession);
  for (const standIn of [run.leaderSession, run.tasks[0].agent]) assert.match(standIn, DESKTOP_ONLY_SESSION);
  assert.equal(run.work[0].claim.session, run.tasks[0].agent);
  assert.match(run.work[0].note, /^Handed over to quiet:~desktop-only-\d+, then asked loud:rev-1\.$/);
  assert.deepEqual(Object.keys(run.counts), [run.tasks[0].agent, "loud:rev-1"]);
  // Everything else is as it was: other agents' sessions, numbers, nulls, and words that only look alike.
  assert.deepEqual([run.tasks[0].reviewer, run.limit, run.ended, run.id, told.pausedAll], ["loud:rev-1", 30, null, "run-1", { paused: false, at: 0 }]);
  // The same session has the same stand-in in another answer, so a page can put the two side by side, and an answer
  // that passes twice reads as it did after the first time.
  const wakes = withoutSessionsOf({ wakes: [{ recipient: "quiet:work-1" }, { recipient: "quiet:other-9" }] }, untold);
  assert.equal(wakes.wakes[0].recipient, run.tasks[0].agent);
  assert.notEqual(wakes.wakes[1].recipient, run.tasks[0].agent);
  assert.deepEqual(withoutSessionsOf(told, untold), told);

  // Inside a sentence or a longer word, a session is taken out wherever its key is, whatever stands around it.
  const prose = (note: string, known: string[] = ["quiet:abc"]) => withoutSessionsOf({ note }, { agents: ["quiet"], known: (key) => known.includes(key) }).note;
  assert.match(
    prose("See ref_quiet:abc and unquiet:abc, then quiet:abc."),
    /^See ref_quiet:~desktop-only-\d+ and unquiet:~desktop-only-\d+, then quiet:~desktop-only-\d+\.$/,
  );
  assert.match(prose("Ask quiet:abc-and-more."), /^Ask quiet:~desktop-only-\d+-and-more\.$/, "an id followed by more of a word");
  // Every place a key could begin is tried: one that follows the agent's own name directly is found too.
  assert.match(prose("See quiet:quiet:abc."), /^See quiet:quiet:~desktop-only-\d+\.$/, "a key that begins inside what looks like another");
  // Where both are sessions, the one that reaches further takes its id with it: neither id is left.
  assert.match(
    withoutSessionsOf({ s: "See quiet:quiet:abc." }, { agents: ["quiet"], known: (key) => key === "quiet:quiet" || key === "quiet:abc" }).s,
    /^See quiet:~desktop-only-\d+\.$/,
  );
  // Also one that begins inside another agent's name, where that longer key is no session.
  assert.match(
    withoutSessionsOf({ s: "See managed-quiet:abc." }, { agents: ["managed-quiet", "quiet"], known: (key) => key === "quiet:abc" }).s,
    /^See managed-quiet:~desktop-only-\d+\.$/,
  );
  // What only looks like one is left as it is: a host and its port, a word and a colon, a session nobody knows.
  for (const plain of ["Open https://quiet:8080/status first.", "Be quiet: nobody is here.", "quiet:never-seen stays."]) assert.equal(prose(plain), plain);
  // A session the answer itself names as one is known by that, with no ledger to ask.
  const self = withoutSessionsOf({ worker: "quiet:w-7", note: "Ask ref_quiet:w-7 about https://quiet:8080." }, ["quiet"]);
  assert.match(self.note, /^Ask ref_quiet:~desktop-only-\d+ about https:\/\/quiet:8080\.$/);
  assert.equal(self.note.includes(self.worker), true);
  // The ledger is asked once for a key, however often the answer has it.
  let asked = 0;
  withoutSessionsOf({ a: "Ask quiet:abc.", b: "Then quiet:abc again, and quiet:abc." }, { agents: ["quiet"], known: (key) => (asked++, key === "quiet:abc") });
  assert.equal(asked, 1);

  // A stand-in is written as no session's key can be. A real session whose id reads like the old stand-ins is one
  // more session, and what the engine takes for a session's key never matches a stand-in.
  const odd = withoutSessionsOf({ worker: "quiet:desktop-only-1", other: "quiet:w-8" }, ["quiet"]);
  assert.match(odd.worker, DESKTOP_ONLY_SESSION);
  assert.notEqual(odd.worker, odd.other);
  for (const standIn of [odd.worker, odd.other, run.leaderSession]) assert.equal(/^[\w-]{1,40}:[\w-]{1,128}$/.test(standIn), false, standIn);
  // Only so many are remembered. Past that an old session gets a new number, and never another's.
  const first = withoutSessionsOf({ s: "quiet:kept-0" }, ["quiet"]).s;
  const others = new Set<string>();
  for (let i = 1; i <= STAND_INS_KEPT; i++) others.add(withoutSessionsOf({ s: `quiet:kept-${i}` }, ["quiet"]).s);
  const again = withoutSessionsOf({ s: "quiet:kept-0" }, ["quiet"]).s;
  assert.deepEqual([others.size, others.has(first), others.has(again), again === first], [STAND_INS_KEPT, false, false, false]);

  // A session named by its agent and its id apart, as a message's sender is: the id is the stand-in's, the same one
  // the session has where it is named in one piece, and a sentence that names it is rid of it too.
  const apart = withoutSessionsOf(
    {
      from: { agent: "quiet", sessionId: "m-1" },
      to: { integration: "quiet", sessionId: "m-2" },
      by: { agent: "loud", sessionId: "m-1" },
      text: "From quiet:m-1.",
      whole: "quiet:m-1",
    },
    ["quiet"],
  );
  assert.equal(`${apart.from.agent}:${apart.from.sessionId}`, apart.whole);
  assert.match(apart.whole, DESKTOP_ONLY_SESSION);
  assert.equal(apart.text, `From ${apart.whole}.`);
  assert.notEqual(apart.to.sessionId, apart.from.sessionId);
  assert.deepEqual(apart.by, { agent: "loud", sessionId: "m-1" }, "another agent's session is as it was");
  assert.equal(JSON.stringify(withoutSessionsOf({ from: { agent: "quiet", sessionId: "m-9" }, text: "quiet:m-9 wrote." }, ["quiet"])).includes("m-9"), false);

  // For another reader, what stands in is that reader's.
  const coordinators = withoutSessionsOf(
    { title: "Fix it (quiet:work-1 has it, quiet:lead-1 leads)." },
    { agents: ["quiet"], known: () => true, standIn: () => "a session" },
  );
  assert.deepEqual(coordinators, { title: "Fix it (a session has it, a session leads)." });
  // With no such agent the answer is the very same one.
  assert.equal(withoutSessionsOf(answer, []), answer);
});

test("an agent that registered as desktop-only is written down, and is known from the ledger alone when the engine starts again without it", () => {
  const db = openDb(":memory:");
  after(() => db.close());
  const none = () => false;
  assert.deepEqual(agentsLeftBehind(db, none), []);
  // The engine's wiring, as src/compose.ts has it: told of every integration as it registers.
  const integrations = new Integrations();
  const remember = rememberDesktopOnly(db);
  integrations.registered = (i) => void (i.workbench?.desktopOnly === true && remember(i.id));
  integrations.register({ id: "shown", name: "Shown everywhere" } as AgentIntegration);
  const release = integrations.enroll({ id: "quiet", name: "Only the desktop app's", workbench: { desktopOnly: true } } as AgentIntegration);
  integrations.enroll({ id: "quiet-too", name: "Another", workbench: { desktopOnly: true } } as AgentIntegration)();
  release();
  // No record names a session of either, and nothing is registered under the names: the ledger still says what
  // they were. "Started again" is a new lookup with nothing kept in memory.
  const accounted = (agent: string) => integrations.get(agent) !== undefined;
  assert.deepEqual(agentsLeftBehind(db, accounted).sort(), ["quiet", "quiet-too"]);
  const known = sessionInLedger(db);
  assert.deepEqual([known("quiet:any-session"), known("shown:any-session"), known("other:any-session")], [true, false, false]);
  // Registered again as an agent shown everywhere, it is accounted for and told as it is.
  integrations.register({ id: "quiet", name: "Shown now" } as AgentIntegration);
  assert.deepEqual(agentsLeftBehind(db, accounted), ["quiet-too"]);
  // Where it can't be written down, the agent isn't registered at all: nothing is handed out under its name, there
  // is nothing to release, and the same registration made again afterwards goes through and can be released.
  db.exec("CREATE TRIGGER no_writing BEFORE INSERT ON desktop_only_agents BEGIN SELECT RAISE(ABORT, 'The ledger takes nothing now.'); END");
  const late = { id: "quiet-late", name: "Later", workbench: { desktopOnly: true } } as AgentIntegration;
  assert.throws(() => integrations.enroll(late), /The ledger takes nothing now/);
  assert.deepEqual([integrations.get("quiet-late"), known("quiet-late:any-session")], [undefined, false]);
  db.exec("DROP TRIGGER no_writing");
  const releaseLate = integrations.enroll(late);
  assert.deepEqual([integrations.get("quiet-late")?.id, known("quiet-late:any-session")], ["quiet-late", true]);
  releaseLate();
  assert.deepEqual([integrations.get("quiet-late"), agentsLeftBehind(db, accounted)], [undefined, ["quiet-late", "quiet-too"]]);
  db.exec("DELETE FROM desktop_only_agents WHERE agent = 'quiet-late'");
  // An agent that never registered with this ledger is known by any record of its sessions: here only a run's
  // history of who had a task, and a policy's list.
  const event = db.prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES ('r1', ?, 'owner', ?, 1)");
  event.run("set-agent", JSON.stringify({ task: "t1", from: "had-it:s1", to: null }));
  event.run("set-reviewer", JSON.stringify({ task: "t1", from: null, to: "reviews-it:s2" }));
  // The policy's own table only, without the run it would be for.
  db.exec("DROP TRIGGER team_autonomy_run");
  db.prepare("INSERT INTO team_autonomy(run, revision, written_at, until, workers, standby, grace_ms, acts_max) VALUES ('r1', 1, 1, 2, ?, ?, 60000, 1)").run(
    JSON.stringify(["listed:s3"]),
    JSON.stringify(["stands-by:s4"]),
  );
  assert.deepEqual(agentsLeftBehind(db, accounted).sort(), ["had-it", "listed", "quiet-too", "reviews-it", "stands-by"]);
  assert.deepEqual(
    ["had-it:s1", "reviews-it:s2", "listed:s3", "stands-by:s4", "had-it:s9"].map((key) => known(key)),
    [true, true, true, true, false],
  );
});
