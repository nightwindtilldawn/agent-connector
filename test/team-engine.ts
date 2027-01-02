// The engine as src/compose.ts composes it, on a ledger of its own, with a test agent's sessions in one project where
// Team is on: for the tests of wake-ups (team-wakes-engine.test.ts, team-owed-engine.test.ts). No session is started
// and no request leaves this computer. The clock is the test's.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { Agent, Sink, TurnMark } from "../src/agents/types.ts";
import { type PlanTask, PLAN_SCHEMA, type TEAM_DEFAULTS, type WakeReason } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { composeEngine, watchTurns } from "../src/compose.ts";
import { openDb } from "../src/db.ts";
import { type CallContext, Integrations, type WorkbenchReplies } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import type { TurnEvidence } from "../src/turn-records.ts";
import { roleTemplates } from "../src/working-roles.ts";

export const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
export const REVIEWS = roleTemplates().find((r) => r.actions.includes("review"))!.id;
export const [LEAD, WORKER, WORKER2, REVIEWER, REVIEWER2, OTHER] = ["lead", "worker", "worker2", "reviewer", "reviewer2", "other"].map((id) => `test:${id}`);
export const SESSIONS = [LEAD, WORKER, WORKER2, REVIEWER, REVIEWER2, OTHER];
export const idOf = (session: string) => session.slice("test:".length);

export const task = (key: string, more: Partial<PlanTask> = {}): PlanTask => ({
  key,
  title: `Task ${key}`,
  objective: `Do ${key}.`,
  acceptance: [`${key} works`],
  dependencies: [],
  agent: WORKER,
  reviewer: REVIEWER,
  ...more,
});
/** Two dependent tasks: the run goes on after the first. */
export const PLAN = [task("one"), task("two", { dependencies: ["one"] })];

/** What a session does in one turn. */
export type Turn = (session: string) => Promise<unknown>;

export interface EngineOptions {
  freeMemoryMb?: () => number;
  /** Default: much. Never the computer's own, which a test must not depend on. */
  freeDiskMb?: () => number | undefined;
  /** When an agent's account may be used again. Default: nobody knows. */
  usageResets?: (agent: string) => number | null;
  /** The one workstream the leader leads the run for, by its name. Default: the whole project. */
  scope?: string;
  /** The tools of another agent's client, which has one session in the project (PEER). */
  peer?: readonly string[];
  /** The owner's limits for wake-ups (src/config.ts). Default: TEAM_DEFAULTS. */
  limits?: Record<keyof typeof TEAM_DEFAULTS, number>;
  /** Its sessions can also call through the agent API, each as the session its relay says it is, with these tools (team-power.test.ts). */
  relayTools?: readonly string[];
  /** Its deliveries are its provider's to control, as Claude Code's and Codex's are: they go only while the owner's billing setting says so. */
  providerManaged?: true;
  /** A look at a folder is waited for, and is over at once: git isn't asked, and nothing ever changed there. For tests that aren't about what a look sees. */
  quickLooks?: true;
  /** The reply channel of its client, in place of the stand-in: the production one over a folder of the test's (team-reply-lifecycle.test.ts). */
  replies?: WorkbenchReplies;
}
export const PEER = "peer:one";

/** A new ledger as this version makes it, made once: bringing one up to date takes longer than most tests. */
let ledger: Buffer | undefined;
function newLedger(root: string): Buffer {
  if (!ledger) {
    const file = join(root, "new.db");
    openDb(file).close();
    ledger = readFileSync(file);
  }
  return ledger;
}

/**
 * The composed engine, with its leader and reviewers appointed. Turns are read from each session's own log, as the
 * engine reads a real one, and what they changed is measured. `play` answers each delivery with a turn.
 */
export async function engine(opts: EngineOptions = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-team-engine-")));
  const [dataDir, folder, logs] = ["data", "project", "logs"].map((name) => join(root, name));
  for (const dir of [dataDir, folder, logs]) mkdirSync(dir);
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  // The clock nobody sets moves with the test's: beside a real one, a slow computer would look like a clock set back
  // (src/team-baselines.ts), and the looks before it would count for nothing.
  let setBack = 0;
  const steady = mock.method(performance, "now", () => Date.now() + setBack);
  writeFileSync(join(dataDir, "ledger.db"), newLedger(root));
  const agent: Agent = {
    id: "test",
    name: "Test",
    discover: () => (existsSync(logs) ? readdirSync(logs).map((f) => join(logs, f)) : []),
    parseLine(value: any, line, sink: Sink) {
      if (value.phase) sink.turn?.({ sessionId: value.session, phase: value.phase, at: value.at, ...(value.ended && { ended: value.ended }) });
      else sink.session({ sessionId: value.session, file: line.path, cwd: value.cwd ?? folder, at: value.at, parent: "none" });
    },
    items: () => [],
  };
  const dispatched: Array<{ to: string; text: string }> = [];
  /** Deliveries no turn has taken yet, and the messages a session's turns took. */
  const waiting: Array<{ to: string; id: string }> = [];
  const taken = new Set<string>();
  /** What became of each reply of the owner's. */
  /** Each reply's word from its channel, which a test can set. None: the channel no longer knows of it. "unreadable": it can't be read now. */
  const replied = new Map<string, "waiting" | "taken" | "started" | "refused" | "unreadable">();
  const inTurn = new Set<string>();
  /** What a session's client says of its open turn, where that isn't what `inTurn` and `closed` make of it. */
  const says = new Map<string, TurnEvidence>();
  /** Sessions whose process ended. */
  const closed = new Set<string>();
  /** The folder each session's client has it in, where that isn't the project's. */
  const folders = new Map<string, string>();
  /** Sessions of which no folder is known, neither by their client nor by their log. */
  const unplaced = new Set<string>();
  /** What a test does while a delivery is proved, before the last look, and what it sees at the handoff itself. */
  /**
   * A message's client starts on it at once, and the journal has heard so, unless the test leaves it waiting to be
   * picked up (`during.queued`): then it is with the client, and a turn that takes it or `s.seen` starts it.
   */
  const started = <T extends { id?: string | null; state?: string }>(sent: T): T => {
    if (during.queued || !sent.id || sent.state !== "queued") return sent;
    taken.add(sent.id);
    s.messenger.follow();
    return { ...sent, state: s.messenger.journal.get(sent.id)?.state ?? sent.state };
  };
  const during: { proof?: () => unknown; handoff?: (session: string) => void; reply?: () => Promise<"taken" | "closed">; queued?: boolean } = {};
  /** What a session's client answers a delivery with, where it doesn't queue it, and what it shows of a message later. */
  const answers = new Map<string, "uncertain">();
  const shows = new Map<string, "unknown" | { failed: string }>();
  const endings = new Map<string, TurnMark["ended"]>();
  /** Sessions their client no longer has: they are gone, whatever becomes of their process. */
  const away = new Set<string>();
  const compose = () => {
    const parts = composeEngine({
      ledger: join(dataDir, "ledger.db"),
      dataDir,
      agents: [agent],
      freeMemoryMb: opts.freeMemoryMb ?? (() => 100_000),
      freeDiskMb: opts.freeDiskMb ?? (() => 100_000),
      ...(opts.usageResets && { usageResets: opts.usageResets }),
      ...(opts.limits && { teamLimits: opts.limits }),
      integrations: (db) => {
        const all = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, [agent]) });
        const at = (id: string) => (unplaced.has(`test:${id}`) ? null : (folders.get(`test:${id}`) ?? folder));
        const info = (id: string) => ({ agent: "test", sessionId: id, title: id, workspace: at(id) });
        all.register({
          id: "test",
          name: "Test",
          teamOverview: true,
          tools: opts.relayTools ?? [
            "list_tasks",
            "claim_task",
            "report_progress",
            "release_task",
            "review_task",
            "propose_plan",
            "organize_sessions",
            "team_overview",
          ],
          // The calls below go to the tools themselves. The dispatcher lets an agent call only if it can be identified.
          identity: opts.relayTools
            ? {
                resolve: async ({ envSessionId }: CallContext) =>
                  envSessionId
                    ? { ok: true, principal: { ...s.principal(`test:${envSessionId}`), workspace: at(envSessionId) }, anchor: {} }
                    : { ok: false, reason: "Nobody can tell whose call this is." },
                stillMatches: (principal: AgentSessionPrincipal, _anchor: unknown, { envSessionId }: CallContext) => principal.sessionId === envSessionId,
                grantContextKey: ({ envSessionId }: CallContext) => envSessionId ?? "none",
              }
            : { resolve: async () => ({ ok: false, reason: "Not asked here." }), stillMatches: () => false, grantContextKey: () => "none" },
          billing: opts.providerManaged
            ? { providerManaged: true }
            : {
                verify: async () => {
                  await during.proof?.();
                  return { source: "subscription", paidFallback: false };
                },
              },
          sessions: {
            eligibility: async (id: string) =>
              away.has(`test:${id}`) ? { ok: false as const, reason: "Its client has no such session." } : { ok: true as const, session: info(id) },
            folderNow: at,
            openNow: (id: string) => (away.has(`test:${id}`) ? (false as const) : { workspace: at(id) }),
            list: () => SESSIONS.filter((s) => !away.has(s)).map((s) => info(idOf(s))),
          },
          turnEvidence: (id: string) => says.get(`test:${id}`) ?? (closed.has(`test:${id}`) ? "gone" : inTurn.has(`test:${id}`) ? "busy" : "idle"),
          delivery: {
            availability: (id: string) => (closed.has(`test:${id}`) ? { ok: false, reason: "Closed." } : { ok: true, needsWake: false }),
            turnActive: async (id: string) => inTurn.has(`test:${id}`),
            observe: (id: string, message: { id: string }) => (taken.has(message.id) ? "observed" : (shows.get(`test:${id}`) ?? "pending")),
            dispatch: async (session: string, message: { id: string; text: string }) => {
              during.handoff?.(`test:${session}`);
              dispatched.push({ to: `test:${session}`, text: message.text });
              waiting.push({ to: `test:${session}`, id: message.id });
              if (answers.get(`test:${session}`) === "uncertain") return { state: "uncertain" as const, reason: "Nobody can tell." };
              return { state: "queued" as const, receipt: message.id };
            },
          },
          // What the owner writes in the app's reply box, as POST /api/sessions/:key/reply sends it (src/server.ts).
          replies: {
            async send(session: string, text: string) {
              // A reply on its way: the test says when its channel answers, and whether it took it.
              if ((await during.reply?.()) === "closed" || closed.has(`test:${session}`)) return { error: "Closed." };
              const id = `r${++calls}`;
              dispatched.push({ to: `test:${session}`, text });
              waiting.push({ to: `test:${session}`, id });
              // Its client starts on it at once, unless the test leaves it waiting to be picked up (`during.queued`).
              replied.set(id, during.queued ? "waiting" : "started");
              during.handoff?.(`test:${session}`);
              return { id };
            },
            status: (_session: string, id: string) => (replied.has(id) && replied.get(id) !== "unreadable" ? { id, state: replied.get(id) } : undefined),
            read: (_session: string, id: string) => {
              if (replied.get(id) === "unreadable") throw new Error("Its status can't be read now.");
              return replied.has(id) ? { id, state: replied.get(id) } : undefined;
            },
          },
          ...(opts.replies && { replies: opts.replies }),
        } as never);
        if (opts.peer)
          all.register({
            id: "peer",
            name: "Peer",
            tools: opts.peer,
            identity: { resolve: async () => ({ ok: false, reason: "Not asked here." }), stillMatches: () => false, grantContextKey: () => "none" },
            billing: { verify: async () => ({ source: "subscription", paidFallback: false }) },
            sessions: {
              eligibility: async (id: string) => ({ ok: true as const, session: { ...info(id), agent: "peer" } }),
              folderNow: () => folder,
              list: () => [{ ...info(PEER.slice("peer:".length)), agent: "peer" }],
            },
            delivery: {
              availability: () => ({ ok: true, needsWake: false }),
              turnActive: async () => false,
              observe: () => "pending",
              dispatch: async (session: string, message: { id: string; text: string }) => {
                dispatched.push({ to: `peer:${session}`, text: message.text });
                return { state: "queued" as const, receipt: message.id };
              },
            },
          } as never);
        return all;
      },
    });
    // A test's ledger needn't outlive a power cut, and waiting for the disk at every write is most of what a test does.
    parts.db.exec("PRAGMA synchronous = OFF");
    if (opts.quickLooks) Object.assign(parts.snapshots, { snapshot: async () => "same", paths: async () => [], tidy: () => {} });
    return { ...parts, turns: watchTurns(parts) };
  };
  const line = (session: string, more: Record<string, unknown> = {}) =>
    appendFileSync(join(logs, `${idOf(session)}.jsonl`), `${JSON.stringify({ session: idOf(session), at: Date.now(), ...more })}\n`);
  for (const session of SESSIONS) line(session);
  const reviews = new Map<string, string>();
  let calls = 0;
  let plans = 0;
  let running = true;
  const s = {
    ...compose(),
    project: "",
    leader: "",
    folder,
    dataDir,
    dispatched,
    waiting,
    during,
    /** How far a session's identity is trusted, where it isn't corroborated. */
    trust: new Map<string, AgentSessionPrincipal["trust"]>(),
    /** The designation each reviewer reviews under. */
    reviews,
    pass: (ms: number) => mock.timers.tick(ms),
    /** Somebody sets the computer's clock back. The one nobody sets goes on. */
    setBack(ms: number) {
      setBack += ms;
      mock.timers.setTime(Date.now() - ms);
    },
    principal: (session: string): AgentSessionPrincipal => ({
      kind: "agent-session",
      agent: "test",
      sessionId: idOf(session),
      workspace: folder,
      evidence: [{ kind: "runtime-corroborated", source: "test" }],
      trust: s.trust.get(session) ?? "corroborated",
    }),
    /** One call of a session's own, through the tool the relay's dispatcher would run, whatever it answers. */
    async ask(session: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
      assert.ok(running, "the engine is stopped");
      mock.timers.tick(1000);
      const answer: any = await s.tools
        .get(name)!
        .run({ principal: s.principal(session), integration: "test", args, idempotencyKey: `c${++calls}`, meta: undefined, grantExpiresAt: 0 } as never);
      await s.workClaims.teamSettled();
      return answer;
    },
    /** The same, for a call that is let through. */
    async call(session: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
      const answer = await s.ask(session, name, args);
      assert.notEqual(answer.ok, false, `${name}: ${JSON.stringify(answer)}`);
      return answer;
    },
    read: (session: string) => s.call(session, "list_tasks"),
    /** A message to a session, which begins a turn of it: from another one, in a pair the owner approved, or from the owner through the app's reply box. */
    async say(from: string | "owner", to: string, text = "Go on.") {
      if (from !== "owner") {
        s.projects.approvePair(from, to);
        return started(await s.call(from, "send_message", { to, text }));
      }
      mock.timers.tick(1000);
      const reply = await s.integrations.get("test")!.replies!.send(idOf(to), text);
      assert.ok("id" in reply, JSON.stringify(reply));
      return reply;
    },
    replied,
    /** The client of a message that was left waiting (`during.queued`) starts on it. The journal hears of it at its next pass, or when its session reports. */
    starts(message: string) {
      taken.add(message);
    },
    /** The owner's message to a session through messaging. */
    async writes(to: string, text = "Go on.") {
      mock.timers.tick(1000);
      return started(
        await s.messenger.send({ from: { kind: "user" }, presenter: "user", idempotencyKey: `u${++calls}`, to: { agent: "test", sessionId: idOf(to) }, text }),
      );
    },
    /** The housekeeping pass, then a pass over the wake-ups once the leader's gathering time is over. */
    async tick() {
      s.workClaims.sweep();
      await s.workClaims.teamSettled();
      mock.timers.tick(61_000);
      await s.teamWakes.tick();
    },
    causes: (reason?: WakeReason) =>
      (
        s.db.prepare("SELECT reason, subject, task, recipient, state FROM team_wake_causes ORDER BY seq").all() as Array<{
          reason: WakeReason;
          subject: string;
          task: string | null;
          recipient: string | null;
          state: string;
        }>
      )
        .filter((c) => reason === undefined || c.reason === reason)
        .map((c) => ({ ...c })),
    /** Everything already waiting is sent and read, so what comes next stands by itself. */
    async quiet() {
      for (let i = 0; i < 3; i++) {
        await s.tick();
        for (const session of SESSIONS) await s.read(session);
        for (const { id } of waiting.splice(0)) taken.add(id);
      }
      // Each read its tasks outside any turn: the engine has seen since that none of them is in one.
      await s.tick();
      assert.deepEqual(
        s.causes().filter((c) => c.state === "waiting"),
        [],
      );
    },
    start: () => s.teamRuns.start(s.project, { goal: "Ship it.", leader: s.leader }).id,
    propose: (run: string, tasks = PLAN) =>
      s.call(LEAD, "propose_plan", {
        run,
        designation: s.leader,
        plan: {
          schema: PLAN_SCHEMA,
          workstream: opts.scope ? { existing: s.scope } : { create: { name: `Work ${++plans}`, purpose: "" } },
          tasks,
        },
      }),
    scope: "",
    decide(run: string, decision: "approve" | "decline") {
      const plan = s.teamPlans.waitingFor(run)!;
      s.teamPlans[decision](plan.id, plan.revision);
      return plan.id;
    },
    /** A run whose approved plan has these tasks: their ids by key. */
    async planned(tasks = PLAN) {
      const run = s.start();
      await s.propose(run, tasks);
      s.decide(run, "approve");
      await s.workClaims.teamSettled();
      return { run, ids: s.idsOf(run) };
    },
    idsOf: (run: string) => Object.fromEntries(s.workClaims.runTasks(run).map((t) => [t.key, t.task])) as Record<string, string>,
    offerOf: (id: string) => (s.db.prepare("SELECT id FROM work_offers WHERE task = ? AND state = 'pending'").get(id) as { id: string } | undefined)?.id,
    accept: async (id: string, session = WORKER) => (await s.call(session, "claim_task", { task: id, offer: s.offerOf(id) })).claim as string,
    async complete(id: string, claim: string, session = WORKER) {
      const { revision } = s.workingState.task(id)!;
      const report = { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] };
      return (await s.call(session, "report_progress", { claim, proposal: { revision, evidence: [{ label: "check", ref: "ran it" }], report } }))
        .proposal as string;
    },
    /** The owner confirms a proposal on the Team page: as it shows it, and again where their own look found more. */
    async confirm(proposal: string) {
      const { task } = s.db.prepare("SELECT task FROM work_proposals WHERE id = ?").get(proposal) as { task: string };
      const { run } = s.db.prepare("SELECT run FROM team_run_tasks WHERE task = ?").get(task) as { run: string };
      const press = () => s.workClaims.confirmProposal(proposal, s.workClaims.runTasks(run).find((t) => t.task === task)!.proposal!.shown);
      const first = await press();
      const { state, reason } = first.reason === "changed-since-shown" ? await press() : first;
      assert.deepEqual([state, reason], ["confirmed", undefined]);
    },
    take: async (proposal: string, session = REVIEWER) =>
      (await s.call(session, "review_task", { designation: reviews.get(session), proposal })).review as string,
    askForChanges: (review: string, session = REVIEWER) =>
      s.call(session, "review_task", {
        review,
        verdict: "changes-requested",
        findings: [{ blocking: true, criterion: 0, text: "It doesn't." }],
        summary: "Looked.",
      }),
    approve: (review: string, session = REVIEWER) => s.call(session, "review_task", { review, verdict: "approved", findings: [], summary: "Looked." }),

    // ---- turns ----

    /** The engine reads what the logs gained, and measures the turns that ended. */
    async readLogs() {
      s.engine.discover();
      s.engine.poll();
      await s.turns.turnChanges.settled();
      await s.teamBaselines.settled();
      await s.workClaims.teamSettled();
    },
    answers,
    shows,
    /** Its client begins a turn with every delivery that waited for it. Its log doesn't say so yet. */
    takes(session: string) {
      mock.timers.tick(1000);
      inTurn.add(session);
      for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i]!.to === session) taken.add(waiting.splice(i, 1)[0]!.id);
    },
    /** Its log says that a turn of it began or ended, now or at `at`. The engine hasn't read that yet. */
    marks: (session: string, phase: "start" | "end", at = Date.now()) => line(session, { phase, at }),
    /** A session's turn begins, with every delivery that waited for it. */
    async begin(session: string) {
      s.takes(session);
      line(session, { phase: "start" });
      if (running) await s.readLogs();
    },
    /** It ends, by its own log's word; or its process is gone, and its log doesn't say so. `more`: what else its end mark has, as how it ended. */
    async end(session: string, how: "ended" | "gone" = "ended", more: { at?: number; ended?: TurnMark["ended"] } = {}) {
      mock.timers.tick(1000);
      inTurn.delete(session);
      if (how === "gone") closed.add(session);
      else line(session, { phase: "end", ...more });
      if (running) await s.readLogs();
    },
    /** Sessions whose log never says that a turn of theirs ended: their client is in no turn any more, and that is all. */
    unended: new Set<string>(),
    async turn(session: string, does: Turn) {
      await s.begin(session);
      await does(session);
      if (s.unended.has(session)) s.leaves(session);
      else await s.end(session, "ended", endings.has(session) ? { ended: endings.get(session) } : {});
    },
    /** How the turns of a session end from now on, by its log's word, where that says more than that they ended: at a usage limit, or an error. */
    endings,
    away,
    reopen: (session: string) => closed.delete(session),
    says,
    /** Its client is in no turn any more, and its log never says that the turn ended. */
    leaves: (session: string) => inTurn.delete(session),
    /** A line of its own in a session's log that is no turn mark, or one that is written late. */
    writesLog: (session: string, late: { phase?: "start" | "end"; at?: number } = {}) => line(session, late),
    /** Its client is in a turn from now on, and its log doesn't say so yet. */
    busy: (session: string) => inTurn.add(session),
    /** Its client has it in another folder from now on, and its log doesn't say so yet. */
    opens(session: string, cwd: string) {
      mkdirSync(cwd, { recursive: true });
      folders.set(session, cwd);
      unplaced.delete(session);
    },
    /** From now on nobody knows where it works: its client doesn't say, and its log never did. */
    unplaces(session: string) {
      unplaced.add(session);
      s.db.prepare("UPDATE sessions SET cwd = NULL WHERE key = ?").run(session);
    },
    /** It works in another folder from now on, also by its own log's word, and also within its turn. */
    async moves(session: string, cwd: string) {
      s.opens(session, cwd);
      line(session, { cwd });
      await s.readLogs();
    },
    /** What src/main.ts runs on its timers, once. */
    async timers() {
      await s.readLogs();
      s.messenger.follow();
      await s.sweep();
      await s.turns.reconcile();
      await s.workClaims.teamSettled();
      await s.teamWakes.tick();
      await s.workClaims.teamSettled();
    },
    /**
     * Each delivery becomes a turn of its session, which does what `does` says, until none comes for five passes of
     * a minute. Returns the sessions whose turns ran, in order. Nothing but the engine's own deliveries starts one.
     */
    async play(does: Record<string, Turn>, most = 60): Promise<string[]> {
      const ran: string[] = [];
      for (let idle = 0; idle < 5; idle++) {
        await s.timers();
        while (waiting.length) {
          const { to } = waiting[0]!;
          assert.ok(ran.length < most, `more than ${most} turns: ${ran.join(" ")}`);
          ran.push(to);
          await s.turn(to, does[to] ?? s.read);
          await s.timers();
          idle = 0;
        }
        mock.timers.tick(61_000);
      }
      return ran;
    },
    /** The engine ends where it stands, as a process does. The sessions and their logs stay. */
    async stop() {
      // What a call started may still be on its way: it would find the ledger closed.
      await s.workClaims.teamSettled();
      await s.turns.turnChanges.settled();
      await s.teamBaselines.settled();
      running = false;
      s.db.close();
    },
    /** Another starts on the same ledger, as src/main.ts starts one. */
    async restart() {
      if (running) await s.stop();
      Object.assign(s, compose());
      running = true;
      s.messenger.retryCleanup();
      s.messenger.follow();
      s.teamWakes.reconcile();
      await s.readLogs();
      await s.turns.reconcile();
    },
    async close() {
      if (running) await s.stop();
      mock.timers.reset();
      steady.mock.restore();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  s.engine.discover();
  s.engine.poll();
  assert.equal(s.messaging.policy.update({ enabled: true }).ok, true);
  const registered = s.projects.register(folder);
  assert.ok(registered.ok);
  s.project = registered.root;
  s.workClaims.setSettings(s.project, { mode: "ask", team: "ask" });
  if (opts.scope) {
    const { revision } = s.workstreams.snapshot();
    s.scope = s.workstreams.apply({ action: "create", expectedRevision: revision, project: s.project, name: opts.scope }).workstream as string;
    const token = s.workClaims.previewScope({ project: s.project, scope: s.scope, kind: "grant", role: TEAM_LEADER, session: LEAD }).token;
    s.leader = ((await s.workClaims.applyScope(token)) as unknown as { designation: string }).designation;
  } else s.leader = (await s.workClaims.designate(s.project, LEAD, TEAM_LEADER)).designation;
  for (const r of [REVIEWER, REVIEWER2]) reviews.set(r, (await s.workClaims.designate(s.project, r, REVIEWS)).designation);
  return s;
}
export type Setup = Awaited<ReturnType<typeof engine>>;
