// The readiness check for leaving a run unattended (src/team-overnight.ts, docs/team-overnight.md), over readers that
// answer what each test says: which line each cause gives, that it is absent without its cause, the order, what
// couldn't be determined, and what a browser and a run's leader are told. test/team/unattended.test.ts reads the same
// check from a real engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AutonomyPolicy,
  type AutonomyView,
  type CoordinationView,
  type OvernightReadiness,
  type SessionReadiness,
  type TeamRun,
  type TeamTaskView,
  type TeamWake,
  WAKE_LOOK_AFTER_MS,
} from "../src/api-types.ts";
import type { Unattended } from "../src/team-autonomy.ts";
import { PROVIDER_TRIES, type ProviderStop, type UsageWindow } from "../src/team-provider-stops.ts";
import type { WorkerDelegation } from "../src/team-workers.ts";
import { leadersPart, type OvernightDeps, type OvernightFor, overnightText, teamOvernight } from "../src/team-overnight.ts";

const NOW = Date.UTC(2026, 11, 29, 22, 0, 0);
const HOUR = 3_600_000;
const [LEAD, WORK, SEES, SPARE, STANDBY, ARBITER] = ["a:lead", "a:work", "b:sees", "a:spare", "a:standby", "c:arbiter"];

const yes = { state: true as const };
/** What a client that takes part in a run lists: the task tools, with the one a wake-up asks it to call. */
const TOOLS = ["whoami", "list_tasks", "claim_task", "report_progress", "release_task", "review_task", "get_replies"];
const ready = (): SessionReadiness => ({
  supported: yes,
  connected: yes,
  advertised: { state: true, tools: [...TOOLS] },
  sessionVerified: yes,
  authorized: { state: true, tools: [...TOOLS] },
  observedWorking: yes,
  unattributedRelays: 0,
});
const wake = (more: Partial<TeamWake> = {}): TeamWake => ({
  id: "w",
  run: "r",
  recipient: WORK,
  causes: [],
  state: "waiting",
  hold: null,
  heldBy: null,
  messageId: null,
  createdAt: NOW,
  sentAt: null,
  settledAt: null,
  ...more,
});
const task = (key: string, more: Partial<TeamTaskView> = {}) =>
  ({
    run: "r",
    task: `t-${key}`,
    key,
    title: `Task ${key}`,
    status: "open",
    applies: true,
    revision: 1,
    approvedRevision: 1,
    reservedFor: WORK,
    reviewer: SEES,
    needsOwner: [],
    listed: null,
    claim: { id: `c-${key}`, session: WORK, state: "active", progress: "", basis: "" },
    proposal: null,
    ...more,
  }) as unknown as TeamTaskView;

/** A run that nothing stops: led, staffed, inside a policy that has somebody for every part. Each test changes one thing. */
interface World {
  run: TeamRun;
  workstream: { id: string; name: string | null } | null;
  pausedAll: boolean;
  messaging: boolean;
  tasks: TeamTaskView[];
  planWaits: boolean;
  view: AutonomyView;
  unattended: Unattended | null;
  holds: Record<string, { rounds: number; state: "held" | "escalated" }>;
  arbitrations: Record<string, { lapsesAt: number }>;
  arbiters: string[];
  arbiterWakesLeft: number;
  delegations: ReturnType<OvernightDeps["delegations"]>;
  claimsAsk: boolean;
  waits: ReturnType<OvernightDeps["waits"]>;
  development: ReturnType<OvernightDeps["development"]>;
  wakes: TeamWake[];
  presence: Record<string, "here" | "gone" | "unknown" | Error>;
  /** What is reported of a session, over a client that is ready. Null: nothing is reported of it at all. */
  readiness: Record<string, Partial<SessionReadiness> | null> | Error;
  /** What the engine's own reading says of the leader's tools (TeamLeadership.equipped). */
  equipped: { state: "met" | "missing" | "unknown"; says: string } | Error | null;
  coordination: CoordinationView | null;
  asking: Array<{ kind: string; state: string }>;
  /** What stopped a session's last turns, and what is known of an agent's account. */
  stops: Record<string, ProviderStop>;
  usage: Record<string, UsageWindow[]>;
}
const policy = (more: Partial<AutonomyPolicy> = {}): AutonomyPolicy => ({
  run: "r",
  revision: 1,
  writtenAt: NOW - HOUR,
  until: NOW + 8 * HOUR,
  workers: [SPARE],
  reviewers: "any",
  standby: [STANDBY],
  succession: "listed",
  workstreamHandoff: null,
  endGoneClaims: true,
  replaceStopped: true,
  graceMs: 600_000,
  actsMax: 40,
  reviewRounds: 2,
  coordinatorWakes: 0,
  arbiterWakes: 0,
  adoption: false,
  withdrawnAt: null,
  ...more,
});
const world = (): World => ({
  run: {
    id: "r",
    project: "p",
    leader: "d",
    leaderSession: LEAD,
    goal: "g",
    state: "running",
    reason: null,
    turnLimit: 40,
    turnsUsed: 10,
    startedAt: NOW - HOUR,
    pausedAt: null,
    endedAt: null,
  },
  workstream: null,
  pausedAll: false,
  messaging: true,
  tasks: [task("a")],
  planWaits: false,
  view: { run: "r", policy: policy(), stands: true, why: null, actsUsed: 3, acts: [] },
  unattended: {
    revision: 1,
    succession: { off: null, held: null, candidates: [{ session: STANDBY, listed: true, presence: "here", lacks: [] }] },
    tasks: [{ task: "t-a", key: "a", worker: WORK, holds: true, kept: false, replacements: [SPARE], reviewer: SEES, reviewers: ["b:other"] }],
  },
  holds: {},
  arbitrations: {},
  arbiters: [ARBITER],
  arbiterWakesLeft: 0,
  delegations: null,
  claimsAsk: false,
  waits: [],
  development: { mode: "coordinate", wake: true, github: true },
  wakes: [],
  presence: {},
  readiness: {},
  equipped: { state: "met", says: "" },
  coordination: null,
  asking: [],
  stops: {},
  usage: {},
});
const depsOf = (w: World): OvernightDeps => ({
  run: (id) => (id === w.run.id ? w.run : null),
  workstream: () => w.workstream,
  pausedAll: () => w.pausedAll,
  messaging: () => w.messaging,
  tasks: () => w.tasks,
  planWaits: () => w.planWaits,
  autonomy: { view: () => w.view, unattended: async () => w.unattended },
  hold: (t) => w.holds[t] ?? null,
  arbitration: (t) => w.arbitrations[t] ?? null,
  arbiters: () => w.arbiters,
  arbiterWakesLeft: () => w.arbiterWakesLeft,
  delegations: () => w.delegations,
  claimsAsk: () => w.claimsAsk,
  waits: () => w.waits,
  development: () => w.development,
  wakes: () => w.wakes,
  presence: async (s) => {
    const answer = w.presence[s] ?? "here";
    if (answer instanceof Error) throw answer;
    return answer;
  },
  readiness: async (sessions) => {
    if (w.readiness instanceof Error) throw w.readiness;
    const given = w.readiness;
    const told = sessions.map((s) => `${s.agent}:${s.sessionId}`).filter((s) => given[s] !== null);
    return new Map(told.map((s) => [s, { ...ready(), ...given[s] }]));
  },
  equipped: async (_run, session) => {
    assert.equal(session, w.run.leaderSession, "the leader's reading is asked for the leader only");
    if (w.equipped instanceof Error) throw w.equipped;
    return w.equipped;
  },
  coordination: () => w.coordination,
  asking: () => ({ requests: w.asking }),
  stop: (session) => w.stops[session] ?? null,
  usage: (agent) => w.usage[agent] ?? [],
  clock: () => NOW,
});
async function read(change: (w: World) => void = () => {}, reader: OvernightFor = {}): Promise<OvernightReadiness> {
  const w = world();
  change(w);
  const check = await teamOvernight(depsOf(w), "r", reader);
  assert.ok(check);
  return check;
}
const ids = (check: OvernightReadiness) => check.lines.map((l) => `${l.when}:${l.id}`);
const lineOf = (check: OvernightReadiness, id: string) => check.lines.find((l) => l.id === id);
const noPolicy =
  (why: AutonomyView["why"], written = true) =>
  (w: World) => {
    w.view = { ...w.view, stands: false, why, policy: written ? w.view.policy : null };
    w.unattended = null;
  };
const coordinated = (more: Partial<CoordinationView> = {}, until = NOW + 9 * HOUR): CoordinationView =>
  ({
    project: "p",
    coordinator: { designation: "dc", session: "a:coord", label: "Coordinator", directs: true },
    authority: {
      project: "p",
      revision: 1,
      designation: "dc",
      session: "a:coord",
      objective: "o",
      scope: [{ workstream: "ws", name: "Search" }],
      powers: { turns: {}, attention: {} },
      writtenAt: NOW - HOUR,
      until,
      actsMax: 20,
      withdrawnAt: null,
    },
    version: 1,
    stands: true,
    why: null,
    actsUsed: 0,
    acts: [],
    moreActs: 0,
    escalations: [],
    requests: [],
    ...more,
  }) as unknown as CoordinationView;
/** A worker delegation for task a that outlasts the policy, given to the run's leader of now, with room for two creations. */
const delegation = (more: Partial<WorkerDelegation> = {}): WorkerDelegation => ({
  grant: "g",
  task: "t-a",
  expires: NOW + 9 * HOUR,
  simultaneous: 1,
  total: 2,
  open: 0,
  started: 0,
  choices: 1,
  reuse: 0,
  current: true,
  continues: false,
  refused: [],
  ...more,
});
const inWorkstream = (w: World) => {
  w.workstream = { id: "ws", name: "Search" };
};

test("Unattended check: a run that nothing stops says so, with the policy's end as the first thing that comes and what was looked at kept apart", async () => {
  const check = await read();
  assert.deepEqual(ids(check), [
    "at:policy-ends",
    "if:turns-run-out",
    "if:policy-steps",
    "if:arbiter-own-turn",
    "holds:succession-ready",
    "holds:ci-by-result",
  ]);
  // This policy lets the run wake no arbiter: said wherever one could be asked, and not where there is none to ask.
  assert.deepEqual(lineOf(check, "arbiter-own-turn")?.keys, ["a"]);
  assert.match(lineOf(check, "arbiter-own-turn")!.says, /the policy doesn't let the run wake an arbiter/);
  assert.equal(lineOf(await read((w) => void (w.arbiters = [])), "arbiter-own-turn"), undefined);
  // One that lets it says so with what is left, and the line is back, in other words, once every wake-up is used.
  const wakes = (left: number) => (w: World) => void ((w.view.policy = policy({ arbiterWakes: 3 })), (w.arbiterWakesLeft = left));
  const woken = await read(wakes(1));
  assert.deepEqual(
    ids(woken).filter((id) => id.includes("arbiter")),
    ["holds:arbiter-woken"],
  );
  assert.match(lineOf(woken, "arbiter-woken")!.says, /1 of 3 such wake-ups is left/);
  const used = await read(wakes(0));
  assert.deepEqual(
    ids(used).filter((id) => id.includes("arbiter")),
    ["if:arbiter-wakes-used"],
  );
  assert.deepEqual([check.goesOn, check.first?.id, check.window, check.open], ["yes", "policy-ends", NOW + 8 * HOUR, 1]);
  // Only what is known is said: the end, what is open and what is left. Nothing estimates how long the work takes.
  assert.deepEqual([lineOf(check, "policy-ends")?.at, lineOf(check, "policy-ends")?.keys], [NOW + 8 * HOUR, ["a"]]);
  assert.match(lineOf(check, "turns-run-out")!.says, /^30 of 40 turns are left\. .*nobody but you raises its limit\.$/);
  assert.match(lineOf(check, "policy-steps")!.says, /^37 of 40 steps are left/);
  assert.equal(lineOf(check, "succession-ready")?.session, STANDBY);
  assert.match(check.note, /allows nothing/);
});

// Each cause gives its line, at its time, and the line is absent without the cause: none of these ids is in the
// run that nothing stops (asserted above and again in the loop).
const CAUSES: Array<[name: string, change: (w: World) => void, line: string]> = [
  ["a run that ended", (w) => void (w.run = { ...w.run, state: "ended" }), "now:run-ended"],
  ["everything paused", (w) => void (w.pausedAll = true), "now:everything-paused"],
  ["agent messaging that is off", (w) => void (w.messaging = false), "now:messaging-off"],
  ["a paused run", (w) => void (w.run = { ...w.run, state: "paused" }), "now:run-paused"],
  ["a plan that waits for approval", (w) => void (w.planWaits = true), "now:plan-waits"],
  ["a turn limit that is used", (w) => void (w.run = { ...w.run, turnsUsed: 40 }), "now:turn-limit"],
  ["no policy", noPolicy("none", false), "now:policy-none"],
  ["a withdrawn policy", noPolicy("withdrawn"), "now:policy-withdrawn"],
  ["a policy whose time ran out", noPolicy("expired"), "now:policy-expired"],
  ["a policy whose steps are used", noPolicy("acts-used"), "now:policy-acts-used"],
  ["no leader", (w) => void (w.run = { ...w.run, leader: null, leaderSession: null }), "now:leader-none"],
  ["a leader that is gone", (w) => void (w.presence[LEAD] = "gone"), "now:leader-gone"],
  ["a leader of whom nothing can be told", (w) => void (w.presence[LEAD] = "unknown"), "unknown:leader-unknown"],
  ["no succession", (w) => void (w.unattended!.succession = { off: "nobody-named", held: null, candidates: [] }), "if:succession-off"],
  [
    "a workstream's run without the owner's word",
    (w) => void (w.unattended!.succession = { off: "workstream-word", held: null, candidates: [] }),
    "if:succession-workstream",
  ],
  [
    "a handoff the leader's role no longer fits",
    (w) => void (w.unattended!.succession = { off: null, held: "role-changed", candidates: [] }),
    "if:succession-held",
  ],
  [
    "a standby that lacks something",
    (w) =>
      void (w.unattended!.succession.candidates = [
        { session: STANDBY, listed: true, presence: "here", lacks: [{ id: "free", state: "missing", says: "It leads another run." }] },
      ]),
    "if:succession-nobody",
  ],
  [
    "a standby that is gone",
    (w) => void (w.unattended!.succession.candidates = [{ session: STANDBY, listed: true, presence: "gone", lacks: [] }]),
    "if:succession-nobody",
  ],
  [
    "a standby of whom nothing can be told",
    (w) => void (w.unattended!.succession.candidates = [{ session: STANDBY, listed: true, presence: "unknown", lacks: [] }]),
    "unknown:succession-unknown",
  ],
  [
    "a successor whose tools can't be told",
    (w) =>
      void (w.unattended!.succession.candidates = [
        { session: STANDBY, listed: false, presence: "here", lacks: [{ id: "tools", state: "unknown", says: "Its client hasn't reported." }] },
      ]),
    "unknown:succession-unknown",
  ],
  ["a task that waits for the owner", (w) => void (w.tasks = [task("a", { needsOwner: ["blocked"] as never })]), "now:task-waits"],
  ["a listed task", (w) => void (w.tasks = [task("a", { listed: { id: null, reason: "stalled", at: NOW, last: null } })]), "now:task-waits"],
  ["a policy that lists no worker", (w) => void (w.view.policy = policy({ workers: [] })), "if:workers-off"],
  ["no listed session that could stand in", (w) => void (w.unattended!.tasks[0]!.replacements = []), "if:worker-no-replacement"],
  [
    "a claim that may not be ended, should its holder go",
    (w) => {
      w.view.policy = policy({ endGoneClaims: false });
      w.unattended!.tasks[0]!.kept = true;
    },
    "if:claims-kept",
  ],
  [
    "a gone worker's claim that may not be ended",
    (w) => {
      w.view.policy = policy({ endGoneClaims: false });
      w.unattended!.tasks[0]!.kept = true;
      w.presence[WORK] = "gone";
    },
    "now:claim-kept-gone",
  ],
  ["a policy that names no reviewers", (w) => void (w.view.policy = policy({ reviewers: "off" })), "if:reviewers-off"],
  ["no other session that could review", (w) => void (w.unattended!.tasks[0]!.reviewers = []), "if:reviewer-none"],
  ["review rounds the leader doesn't manage", (w) => void (w.view.policy = policy({ reviewRounds: 0 })), "if:rounds-off"],
  ["no independent arbiter", (w) => void (w.arbiters = []), "if:arbiter-none"],
  ["a review that is held", (w) => void (w.holds["t-a"] = { rounds: 2, state: "held" }), "if:review-held"],
  ["no worker delegation where one could be given", (w) => void (w.delegations = []), "if:delegation-none"],
  ["a delegation that ends before the policy", (w) => void (w.delegations = [delegation({ expires: NOW + 2 * HOUR })]), "at:delegation-ends"],
  ["a delegation whose creations are used", (w) => void (w.delegations = [delegation({ started: 2 })]), "if:delegation-used"],
  [
    "a model choice that was refused",
    (w) => void (w.delegations = [delegation({ refused: [{ id: "x", model: "m", reason: "model-differs" }] })]),
    "if:delegation-choice-refused",
  ],
  ["a delegation, which is its leader's alone", (w) => void (w.delegations = [delegation()]), "if:delegation-leaders"],
  [
    "a delegation the owner let go on, under a policy that hands no workstream's run on",
    (w) => void (w.delegations = [delegation({ continues: true })]),
    "if:delegation-leaders",
  ],
  [
    "a delegation the owner let go on with the leader the policy names",
    (w) => {
      w.view.policy = policy({ workstreamHandoff: { role: "r", actions: [], endOpen: true } });
      w.delegations = [delegation({ continues: true })];
    },
    "holds:delegation-goes-on",
  ],
  ["a delegation given to an earlier leader", (w) => void (w.delegations = [delegation({ current: false })]), "now:delegation-earlier-leader"],
  [
    "a delegation in a project whose claims wait for the owner",
    (w) => {
      w.delegations = [delegation()];
      w.claimsAsk = true;
    },
    "if:delegation-asks",
  ],
  [
    "an overdue wait",
    (w) => void (w.waits = [{ id: 1, claim: "c-a", task: "t-a", kind: "tests", note: "", began: NOW - HOUR, until: NOW - 1, on: null, overdue: true }]),
    "if:wait-overdue",
  ],
  ["development coordination that wakes nobody", (w) => void (w.development = { mode: "observe", wake: false, github: true }), "holds:ci-by-time"],
  ["a worker that is gone, with somebody for its task", (w) => void (w.presence[WORK] = "gone"), "if:session-gone"],
  [
    "a worker that is gone, with nobody for its task",
    (w) => {
      w.presence[WORK] = "gone";
      w.unattended!.tasks[0]!.replacements = [];
    },
    "now:session-gone",
  ],
  ["a reviewer of whom nothing can be told", (w) => void (w.presence[SEES] = "unknown"), "unknown:session-unknown"],
  [
    "a session whose agent has no tools",
    (w) => void (w.readiness = { [WORK]: { supported: { state: false, reason: "This agent declares no Agent Connector tools." } } }),
    "now:session-unsupported",
  ],
  [
    "a session without access",
    (w) => void (w.readiness = { [SEES]: { authorized: { state: false, reason: "Its access was revoked." } } }),
    "now:session-access",
  ],
  ["a client that listed no tools", (w) => void (w.readiness = { [WORK]: { advertised: { state: false } } }), "now:session-tools"],
  ["a client that started and never connected", (w) => void (w.readiness = { [SEES]: { connected: { state: false } } }), "now:session-tools"],
  [
    "a client whose list has no list_tasks",
    (w) => void (w.readiness = { [WORK]: { advertised: { state: true, tools: ["whoami", "send_message"] } } }),
    "now:session-tools",
  ],
  [
    "a leader without what leading takes",
    (w) => void (w.equipped = { state: "missing", says: "The tool list its client reported has no propose_plan." }),
    "now:session-tools",
  ],
  ["a session of which nothing is reported", (w) => void (w.readiness = { [WORK]: null }), "unknown:session-tools-unknown"],
  [
    "a client whose list isn't known to be the current one",
    (w) => void (w.readiness = { [SEES]: { advertised: { state: "unknown", reason: "Its list is from before the tools changed." } } }),
    "unknown:session-tools-unknown",
  ],
  [
    "a leader whose tools can't be told",
    (w) => void (w.equipped = { state: "unknown", says: "Its client hasn't reported the tool list as it is now." }),
    "unknown:session-tools-unknown",
  ],
  [
    "a wake-up that may or may not have arrived, for a task that is open",
    (w) => void (w.wakes = [wake({ state: "uncertain", sentAt: NOW, causes: [{ reason: "task-offered" as never, subject: "o", task: "t-a", at: NOW }] })]),
    "if:wake-uncertain",
  ],
  [
    "a wake-up that may or may not have arrived, for nothing that is known to wait",
    (w) => void (w.wakes = [wake({ state: "uncertain", sentAt: NOW, causes: [{ reason: "offer" as never, subject: "o", task: "t-gone", at: NOW }] })]),
    "unknown:wake-uncertain",
  ],
  [
    "an earlier run's wake-up that may or may not have arrived, with this run's behind it",
    (w) => void (w.wakes = [wake({ hold: "outstanding" }), wake({ id: "x", run: "earlier", state: "uncertain", sentAt: NOW - HOUR })]),
    "now:wake-earlier-uncertain",
  ],
  [
    "a session whose access can't be told",
    (w) => void (w.readiness = { [WORK]: { authorized: { state: "unknown", reason: "No client is connected." } } }),
    "unknown:session-access-unknown",
  ],
  ["readiness that can't be read", (w) => void (w.readiness = new Error("no")), "unknown:readiness-unread"],
  [
    "a wake-up for a closed session",
    (w) =>
      void (w.wakes = [
        {
          id: "w",
          run: "r",
          recipient: WORK,
          causes: [],
          state: "waiting",
          hold: "closed",
          heldBy: null,
          messageId: null,
          createdAt: NOW,
          sentAt: null,
          settledAt: null,
        },
      ]),
    "now:wake-closed",
  ],
  [
    "the coordinator's question to the owner",
    (w) => {
      inWorkstream(w);
      w.coordination = coordinated({
        escalations: [
          { id: "e", kind: "turns", session: "a:coord", run: "r", seenLimit: 40, askedLimit: 60, words: "", state: "open", createdAt: NOW, decidedAt: null },
        ],
      });
    },
    "now:coordinator-asks-turns",
  ],
  [
    "a request that waits for the coordinator",
    (w) => {
      inWorkstream(w);
      w.coordination = coordinated();
      w.asking = [{ kind: "turns", state: "open" }];
    },
    "if:coordinator-request",
  ],
  [
    "a request nobody will answer",
    (w) => {
      inWorkstream(w);
      w.coordination = coordinated({ stands: false, why: "expired" });
      w.asking = [{ kind: "decision", state: "open" }];
    },
    "now:coordinator-request",
  ],
  [
    "a coordinator's authority that ends before the policy",
    (w) => {
      inWorkstream(w);
      w.coordination = coordinated({}, NOW + 2 * HOUR);
    },
    "at:coordinator-ends",
  ],
];

test("Unattended check: each cause gives its own line at its time, and none of them is there without its cause", async () => {
  const quiet = new Set(ids(await read()));
  for (const [name, change, line] of CAUSES) {
    assert.ok(!quiet.has(line), `${line} is in the run that nothing stops`);
    const check = await read(change);
    assert.ok(ids(check).includes(line), `${name}: ${line} among ${ids(check).join(" ")}`);
    const found = check.lines.find((l) => `${l.when}:${l.id}` === line)!;
    assert.ok(found.says.length > 10, `${name}: says what is so`);
    if (found.when !== "holds") assert.ok(found.can.length > 10, `${name}: says what the owner can do`);
    const stops = line.startsWith("now:");
    assert.equal(check.goesOn === "no", stops || check.lines.some((l) => l.when === "now"), `${name}: whether it goes on`);
  }
});

test("Unattended check: a wake-up that waits for a turn to end, or for something that passes by itself, is no line", async () => {
  for (const hold of ["busy", "grouping", "outstanding", "folder-busy", "sessions-working"] as const) {
    const check = await read(
      (w) =>
        void (w.wakes = [
          {
            id: "w",
            run: "r",
            recipient: WORK,
            causes: [],
            state: "waiting",
            hold,
            heldBy: null,
            messageId: null,
            createdAt: NOW,
            sentAt: null,
            settledAt: null,
          },
        ]),
    );
    assert.deepEqual(
      check.lines.filter((l) => l.id.startsWith("wake-")),
      [],
      hold,
    );
  }
});

test("Unattended check: a wake-up that isn't allowed stops the run once it has lasted, is no line before, and is said once with agent messaging off", async () => {
  const held = (age: number, messaging = true) =>
    read((w) => {
      w.messaging = messaging;
      w.wakes = [wake({ hold: "not-permitted", createdAt: NOW - age })];
    });
  // What holds it may pass by itself, and does for a moment in a run that goes well: it is no line until the Team page
  // asks the owner to look too.
  const young = await held(WAKE_LOOK_AFTER_MS - 1);
  assert.deepEqual([young.goesOn, lineOf(young, "wake-not-permitted")], ["yes", undefined]);
  const old = await held(WAKE_LOOK_AFTER_MS);
  const line = lineOf(old, "wake-not-permitted")!;
  assert.deepEqual([old.goesOn, old.first?.id, line.when, line.session], ["no", "wake-not-permitted", "now", WORK]);
  assert.match(line.can, /^It is tried again by itself\. Look at the session/);
  // With messaging off every wake-up is held so: why is said once, and not as something wrong with a session.
  const off = await held(WAKE_LOOK_AFTER_MS, false);
  assert.deepEqual([off.goesOn, off.first?.id, lineOf(off, "wake-not-permitted")], ["no", "messaging-off", undefined]);
  assert.equal(lineOf(off, "messaging-off")!.can, "Turn agent messaging on in Settings.");
});

test("Unattended check: a wake-up that was taken, or one that is settled or dismissed, is no line, and another run's is named by nothing of that run", async () => {
  const cause = { reason: "offer" as never, subject: "o", task: "t-a", at: NOW };
  const none: Array<[string, TeamWake[]]> = [
    ["sent and taken, not read yet", [wake({ state: "sent", sentAt: NOW, causes: [cause] })]],
    ["being sent", [wake({ state: "sending", causes: [cause] })]],
    ["uncertain, and dismissed by the owner", [wake({ state: "uncertain", sentAt: NOW - HOUR, settledAt: NOW, causes: [cause] })]],
    ["answered", [wake({ state: "answered", sentAt: NOW - HOUR, settledAt: NOW, causes: [cause] })]],
    ["unanswered", [wake({ state: "unanswered", sentAt: NOW - HOUR, settledAt: NOW, causes: [cause] })]],
    ["this run's behind one that was taken", [wake({ hold: "outstanding" }), wake({ id: "x", run: "earlier", state: "sent", sentAt: NOW })]],
    ["another run's uncertain one, with nothing of this run behind it", [wake({ id: "x", run: "earlier", state: "uncertain", sentAt: NOW })]],
  ];
  for (const [name, wakes] of none) {
    const check = await read((w) => void (w.wakes = wakes));
    assert.deepEqual([check.goesOn, check.lines.filter((l) => l.id.startsWith("wake-"))], ["yes", []], name);
  }

  // This run's own and an earlier run's to one session: said once, as this run's. With only the earlier run's, the
  // line names the session and nothing of that run: not its id, not what it was for. (The policy keeps who stopped.)
  const keeps = (w: World) => void (w.view.policy = policy({ replaceStopped: false }));
  const both = await read(
    (w) =>
      void (keeps(w),
      (w.wakes = [wake({ state: "uncertain", sentAt: NOW, causes: [cause] }), wake({ id: "x", run: "earlier-run", state: "uncertain", sentAt: NOW - HOUR })])),
  );
  assert.deepEqual(
    both.lines.filter((l) => l.id.startsWith("wake-")).map((l) => [l.id, l.when, l.session, l.keys]),
    [["wake-uncertain", "now", WORK, ["a"]]],
  );
  const earlier = await read(
    (w) =>
      void (keeps(w),
      (w.wakes = [
        wake({ hold: "outstanding", causes: [cause] }),
        wake({
          id: "wake-of-earlier",
          run: "earlier-run",
          state: "uncertain",
          sentAt: NOW - HOUR,
          causes: [{ ...cause, subject: "its-offer", task: "its-task" }],
        }),
      ])),
  );
  const line = lineOf(earlier, "wake-earlier-uncertain")!;
  assert.deepEqual([earlier.goesOn, line.when, line.session, line.keys], ["no", "now", WORK, undefined]);
  for (const word of ["earlier-run", "wake-of-earlier", "its-offer", "its-task"]) assert.ok(!JSON.stringify(earlier).includes(word), word);
  // A leader's own wake-up that may not have arrived, with work open, stops the run as well, and its leader isn't told of it: only the owner can dismiss it.
  const leads = await read(
    (w) => void (keeps(w), (w.wakes = [wake({ recipient: LEAD, state: "uncertain", sentAt: NOW, causes: [{ ...cause, task: null }] })])),
  );
  assert.deepEqual([lineOf(leads, "wake-uncertain")?.when, JSON.stringify(leadersPart(leads)).includes("wake-")], ["now", false]);
});

test("Unattended check: a wake-up that may not have arrived is no stop where the policy gives all its session was asked for to somebody who is there", async () => {
  const sent = (reason: string, recipient = WORK, task: string | null = "t-a") =>
    wake({ recipient, state: "uncertain", sentAt: NOW, causes: [{ reason: reason as never, subject: "o", task, at: NOW }] });
  const when = async (wakes: TeamWake[], change: (w: World) => void = () => undefined) => {
    const line = lineOf(await read((w) => void ((w.wakes = wakes), change(w))), "wake-uncertain")!;
    assert.equal(/another session takes its part\.$/.test(line.says), line.when === "if", line.says);
    return line.when;
  };
  const kept = (w: World) => void (w.view.policy = policy({ replaceStopped: false }));
  const nobody = (w: World) => void (w.unattended!.tasks[0]!.replacements = []);
  const offer = [sent("task-offered")];
  assert.deepEqual([await when(offer), await when(offer, kept), await when(offer, nobody)], ["if", "now", "now"]);
  assert.equal(await when(offer, (w) => void (w.unattended!.tasks[0]!.kept = true)), "now", "its claim isn't the engine's to end");
  // A reviewer is replaced under the policy's word for reviewers.
  const review = [sent("review-ready", SEES)];
  assert.deepEqual([await when(review, kept), await when(review, (w) => void (w.unattended!.tasks[0]!.reviewers = []))], ["if", "now"]);
  const leads = [sent("task-blocked", LEAD)];
  assert.deepEqual(
    [await when(leads), await when(leads, kept), await when(leads, (w) => void (w.unattended!.succession.candidates = []))],
    ["if", "now", "now"],
  );
  // An arbiter and the project's coordinator have nobody in their place.
  const ruling = wake({
    id: "c",
    recipient: WORK,
    hold: "outstanding",
    causes: [{ reason: "arbitration-asked" as never, subject: "p", task: "t-a", at: NOW }],
  });
  assert.equal(await when([...offer, ruling]), "now");
  // All that waits for it counts: one part that nobody would take is enough.
  const behind = wake({ id: "b", recipient: WORK, hold: "outstanding", causes: [{ reason: "review-ready" as never, subject: "p", task: "t-none", at: NOW }] });
  assert.equal(await when([...offer, behind]), "now");
});

test("Unattended check: a usage limit that stopped a session, or is near, is said with when it passes and with what the policy makes of it", async () => {
  const MINUTE = 60_000;
  const stop = (why: ProviderStop["why"], turns: number): ProviderStop => ({
    why,
    turn: 9,
    turns,
    mixed: false,
    since: NOW - 30 * MINUTE,
    last: NOW - 5 * MINUTE,
    reset: null,
    wait: 20 * MINUTE,
  });
  // The run goes on all the same: what is stopped is asked again by itself.
  const replaced = await read((w) => void (w.stops = { [WORK]: stop("usage-limit", 3) }));
  const line = lineOf(replaced, "session-stopped")!;
  assert.deepEqual([replaced.goesOn, line.when, line.session, line.can], ["yes", "if", WORK, ""]);
  assert.match(line.says, /ended at a usage limit, as 3 in a row did\. It is asked again by itself, at 20\d\d-\S+Z at the earliest\.$/);
  const kept = await read((w) => {
    w.view.policy = policy({ replaceStopped: false });
    w.stops = { [LEAD]: stop("provider-error", 1) };
  });
  assert.match(
    lineOf(kept, "session-stopped")!.says,
    /ended at an error of its provider\. .*Until then its work waits: the policy replaces only a session that is gone\.$/,
  );
  assert.match(lineOf(kept, "session-stopped")!.can, /replacing a session that has stopped/);
  assert.equal(lineOf(kept, "stopped-kept")?.when, "if");
  assert.equal(lineOf(replaced, "stopped-kept"), undefined);
  // After so many in a row it is asked no more: nothing is promised, and what can be done is said. Under a policy that
  // replaces such a session the run may go on without the owner. Otherwise it waits for them now.
  const spent = async (replaceStopped: boolean) => {
    const of = await read((w) => {
      w.view.policy = policy({ replaceStopped });
      w.stops = { [WORK]: stop("usage-limit", PROVIDER_TRIES) };
    });
    assert.equal(lineOf(of, "session-stopped"), undefined);
    return lineOf(of, "session-tries-spent")!;
  };
  // In a row are both reasons counted, and each line says so where both are there.
  const both12 = await read((w) => void (w.stops = { [WORK]: { ...stop("provider-error", PROVIDER_TRIES), mixed: true } }));
  assert.match(lineOf(both12, "session-tries-spent")!.says, /^This session's last 12 turns all ended at a usage limit or an error of its provider\./);
  const both3 = await read((w) => void (w.stops = { [WORK]: { ...stop("usage-limit", 3), mixed: true } }));
  assert.match(
    lineOf(both3, "session-stopped")!.says,
    /ended at a usage limit\. The last 3 in a row ended at a usage limit or an error of its provider\. It is asked again by itself/,
  );
  const [waits, goes] = [await spent(false), await spent(true)];
  assert.deepEqual([waits.when, waits.session, goes.when, goes.session], ["now", WORK, "if", WORK]);
  for (const said of [waits, goes]) {
    assert.match(
      said.says,
      /^This session's last 12 turns all ended at a usage limit\. It isn't asked again by itself, and what it was asked for is listed as stalled\./,
    );
    assert.doesNotMatch(said.says, /at the earliest/);
    assert.match(said.can, /^Once its provider lets it work again, open the session and tell it to go on\./);
  }
  assert.match(waits.can, /Or name another session for its task/);

  // One that is near: the agent's account, once, however many of its sessions take part. Not one that has reset since
  // it was read, or whose reset nobody knows.
  const agent = WORK.slice(0, WORK.indexOf(":"));
  const windows = [
    { label: "5h", usedPercent: 84.6, resetAt: NOW + HOUR },
    { label: "Week", usedPercent: 97, resetAt: NOW - 1 },
    { label: "Month", usedPercent: 97, resetAt: null },
    { label: "Opus", usedPercent: 79, resetAt: NOW + HOUR },
  ];
  const near = await read((w) => void (w.usage = { [agent]: windows }));
  assert.equal(near.lines.filter((l) => l.id === "usage-near").length, 1);
  assert.match(lineOf(near, "usage-near")!.says, /has used 84% of its 5h limit, which resets at 20\d\d-\S+Z\. A session that reaches a limit/);
  assert.doesNotMatch(lineOf(near, "usage-near")!.says, /Week|Month|Opus/);
  // Where it stopped a session already, that is what is said.
  const both = await read((w) => {
    w.usage = { [agent]: windows };
    w.stops = { [WORK]: stop("usage-limit", 1) };
  });
  assert.deepEqual([!!lineOf(both, "session-stopped"), lineOf(both, "usage-near")], [true, undefined]);
});

test("Unattended check: with messages between agents off nothing can be woken, and a wake-up that waits for disk space is said as one", async () => {
  const off = await read((w) => void (w.messaging = false));
  assert.deepEqual([off.goesOn, off.first?.id, lineOf(off, "messaging-off")?.when], ["no", "messaging-off", "now"]);
  const full = await read((w) => void (w.wakes = [wake({ hold: "low-disk" })]));
  assert.deepEqual([full.goesOn, lineOf(full, "wake-low-disk")?.says], ["no", "A wake-up for this session waits: little disk space is free."]);
});

test("Unattended check: of a gone worker's tasks, the one it holds under a claim that is kept stops now, and one it only is named for can be given to another", async () => {
  const gone = (more: (w: World) => void = () => {}) =>
    read((w) => {
      w.view.policy = policy({ endGoneClaims: false });
      w.tasks = [task("a"), task("b", { claim: null })];
      w.unattended!.tasks = [
        { task: "t-a", key: "a", worker: WORK, holds: true, kept: true, replacements: [SPARE], reviewer: SEES, reviewers: ["b:other"] },
        { task: "t-b", key: "b", worker: WORK, holds: false, kept: false, replacements: [SPARE], reviewer: SEES, reviewers: ["b:other"] },
      ];
      w.presence[WORK] = "gone";
      more(w);
    });
  const of = (c: OvernightReadiness) =>
    ["claim-kept-gone", "session-gone", "claims-kept"].map((id) => lineOf(c, id)).map((l) => l && [l.when, l.session, l.keys]);
  let check = await gone();
  assert.deepEqual(of(check), [["now", WORK, ["a"]], ["if", WORK, ["b"]], undefined]);
  assert.deepEqual([check.goesOn, check.first?.id], ["no", "claim-kept-gone"]);
  assert.match(lineOf(check, "claim-kept-gone")!.says, /nobody is named in its place/);
  // With nobody for the task it is only named for, that one stops as well, by its own line.
  check = await gone((w) => void (w.unattended!.tasks[1]!.replacements = []));
  assert.deepEqual(of(check), [["now", WORK, ["a"]], ["now", WORK, ["b"]], undefined]);
  // The session there: nothing stops, and what would if it went is said of the task it holds only.
  check = await gone((w) => void (w.presence[WORK] = "here"));
  assert.deepEqual([check.goesOn, of(check)], ["yes", [undefined, undefined, ["if", undefined, ["a"]]]]);
  // Where the owner allowed ending a gone worker's claim, both are tasks another session can be named for.
  check = await gone((w) => {
    w.view.policy = policy({ endGoneClaims: true });
    w.unattended!.tasks[0]!.kept = false;
  });
  assert.deepEqual([check.goesOn, of(check)], ["yes", [undefined, ["if", WORK, ["a", "b"]], undefined]]);
});

test("Unattended check: tool readiness that isn't known is said as not determined, by the engine's own two readings", async () => {
  // Each alone, over a run that nothing else stops: none of them reads as fine.
  const cases: Array<[string, (w: World) => void, string, "no" | "unknown"]> = [
    ["nothing reported of a worker", (w) => void (w.readiness = { [WORK]: null }), "session-tools-unknown", "unknown"],
    ["a reviewer's relay that never connected", (w) => void (w.readiness = { [SEES]: { connected: { state: false } } }), "session-tools", "no"],
    [
      "a worker's list that isn't known to be current",
      (w) => void (w.readiness = { [WORK]: { advertised: { state: "unknown" } } }),
      "session-tools-unknown",
      "unknown",
    ],
    [
      "a worker's current list without list_tasks",
      (w) => void (w.readiness = { [WORK]: { advertised: { state: true, tools: ["whoami"] } } }),
      "session-tools",
      "no",
    ],
    [
      "a leader the engine can't tell of",
      (w) => void (w.equipped = { state: "unknown", says: "Its client hasn't reported." }),
      "session-tools-unknown",
      "unknown",
    ],
    ["a leader's reading that fails", (w) => void (w.equipped = new Error("no")), "session-tools-unknown", "unknown"],
  ];
  for (const [name, change, id, goesOn] of cases) {
    const check = await read(change);
    assert.deepEqual(
      [check.goesOn, check.lines.filter((l) => l.id.startsWith("session-tools")).map((l) => l.id)],
      [goesOn, [id]],
      `${name}: ${ids(check).join(" ")}`,
    );
  }
  // What the engine says of the leader is the line's words, and a known no comes before what isn't known.
  const led = await read((w) => {
    w.equipped = { state: "missing", says: "The tool list its client reported has no propose_plan." };
    w.readiness = { [WORK]: null };
  });
  assert.match(lineOf(led, "session-tools")!.says, /has no propose_plan\.$/);
  assert.deepEqual([led.goesOn, lineOf(led, "session-tools")?.session, lineOf(led, "session-tools-unknown")?.session], ["no", LEAD, WORK]);
});

test("Unattended check: the lines are in the order they would stop the run: what holds now, then by time, then what would, then what couldn't be determined", async () => {
  const check = await read((w) => {
    inWorkstream(w);
    w.run = { ...w.run, state: "paused" };
    w.tasks = [task("a", { needsOwner: ["blocked"] as never }), task("b")];
    w.coordination = coordinated({}, NOW + 3 * HOUR);
    w.delegations = [delegation({ task: "t-b", expires: NOW + 2 * HOUR })];
    w.presence[SEES] = "unknown";
    w.arbiters = [];
  });
  const whens = check.lines.map((l) => l.when);
  assert.deepEqual(
    whens,
    [...whens].sort((a, b) => ["now", "at", "if", "unknown", "holds"].indexOf(a) - ["now", "at", "if", "unknown", "holds"].indexOf(b)),
  );
  // What comes at a known time is in the order of the clock, whichever part it is of.
  assert.deepEqual(
    check.lines.filter((l) => l.when === "at").map((l) => [l.id, l.at]),
    [
      ["delegation-ends", NOW + 2 * HOUR],
      ["coordinator-ends", NOW + 3 * HOUR],
      ["policy-ends", NOW + 8 * HOUR],
    ],
  );
  assert.deepEqual([check.goesOn, check.first?.id], ["no", "run-paused"]);
  // Without anything that holds now, the first is the first by the clock.
  const later = await read((w) => void (w.delegations = [delegation({ expires: NOW + 2 * HOUR })]));
  assert.deepEqual([later.goesOn, later.first?.id, later.first?.at], ["yes", "delegation-ends", NOW + 2 * HOUR]);
});

test("Unattended check: what a reader has no answer for is said as not determined, never as fine and never as a stop", async () => {
  // Whether a session is there couldn't be asked at all: the answer is the same as "can't tell".
  const check = await read((w) => {
    w.presence[LEAD] = new Error("the integration didn't answer");
    w.presence[WORK] = "unknown";
  });
  assert.deepEqual(
    check.lines.filter((l) => l.when === "unknown").map((l) => [l.id, l.session]),
    [
      ["leader-unknown", LEAD],
      ["session-unknown", WORK],
    ],
  );
  assert.deepEqual([check.goesOn, check.first?.id], ["unknown", "policy-ends"]);
  for (const l of check.lines.filter((l) => l.when === "unknown")) assert.match(l.says, /couldn't be determined/);
  // Something that stops it now is said first, and the answer is then "no", whatever else isn't known.
  const both = await read((w) => {
    w.presence[WORK] = "unknown";
    w.planWaits = true;
  });
  assert.deepEqual([both.goesOn, both.first?.id], ["no", "plan-waits"]);
  // A run with no policy says so once: what a policy would find for each task is nothing anybody read.
  const none = await read(noPolicy("none", false));
  assert.deepEqual(
    none.lines.filter((l) => l.part === "tasks" || l.part === "reviews" || l.part === "leading"),
    [],
  );
  assert.equal(none.window, null);
});

test("Unattended check: a browser is named no session it isn't told of, and loses no line for it", async () => {
  const change = (w: World) => {
    w.presence[WORK] = "gone";
    w.presence[SEES] = "unknown";
  };
  const all = await read(change);
  const browser = await read(change, { visible: (s) => s !== WORK && s !== STANDBY });
  assert.deepEqual(ids(browser), ids(all));
  assert.deepEqual(
    browser.lines.map((l) => l.session ?? null).filter(Boolean),
    all.lines.map((l) => l.session ?? null).filter((s) => s && s !== WORK && s !== STANDBY),
  );
  assert.ok(!JSON.stringify(browser).includes(WORK) && !JSON.stringify(browser).includes(STANDBY));
  // No sentence names a session: only the field does, which is what is left out.
  for (const l of all.lines) for (const s of [LEAD, WORK, SEES, SPARE, STANDBY, ARBITER]) assert.ok(!l.says.includes(s) && !l.can.includes(s), l.id);
});

test("Unattended check: a run's leader is told only what it can do something about, with no session named", async () => {
  const check = await read((w) => {
    inWorkstream(w);
    w.coordination = coordinated();
    w.asking = [{ kind: "turns", state: "open" }];
    w.holds["t-a"] = { rounds: 2, state: "held" };
    w.arbitrations["t-a"] = { lapsesAt: NOW + HOUR };
    w.presence[WORK] = "gone";
    w.tasks = [task("a", { needsOwner: ["blocked"] as never })];
    w.delegations = [];
  });
  const part = leadersPart(check) as { lines: Array<Record<string, unknown>>; window: number; open: number };
  assert.deepEqual(
    part.lines.map((l) => l.id),
    ["policy-ends", "turns-run-out", "review-held", "delegation-none", "coordinator-request"],
  );
  // Not the owner's own matters (a task that waits for the owner, a session that is gone, the policy's steps), and
  // nothing that stops nothing.
  for (const l of part.lines)
    assert.deepEqual(
      Object.keys(l).filter((k) => !["id", "when", "says", "at", "keys"].includes(k)),
      [],
    );
  for (const s of [LEAD, WORK, SEES, SPARE, STANDBY, ARBITER, "a:coord"]) assert.ok(!JSON.stringify(part).includes(s), s);
  assert.match(
    String(part.lines.find((l) => l.id === "turns-run-out")?.says),
    /coordinator may move turns to it from another workstream until 2026-12-30T07:00Z/,
  );
  assert.match(
    String(part.lines.find((l) => l.id === "review-held")?.says),
    /after 2 rounds without progress, and an arbiter was asked to rule by 2026-12-29T23:00Z/,
  );
});

test("Unattended check: a task handed to the owner is said once, as what waits for the owner, and a task that is done is no line", async () => {
  const check = await read((w) => {
    w.tasks = [task("a", { needsOwner: ["review-rounds"] as never }), task("b", { status: "done" })];
    w.holds["t-a"] = { rounds: 2, state: "escalated" };
    w.holds["t-b"] = { rounds: 2, state: "held" };
  });
  assert.deepEqual(
    check.lines.filter((l) => l.keys?.includes("a") && l.when === "now").map((l) => l.id),
    ["task-waits"],
  );
  assert.equal(lineOf(check, "review-held"), undefined);
  assert.equal(check.open, 1);
});

test("Unattended check: the text says the same lines under the same headings, and there is no such check for no such run", async () => {
  const check = await read((w) => void (w.planWaits = true));
  const text = overnightText(check);
  assert.match(
    text,
    /^# Unattended check, 2026-12-29T22:00Z\n\nSomething stops this run now\.\n\n## Stops it now\n\n- A plan of the run waits for your approval\. Approve it, change it or decline it\.\n/,
  );
  for (const l of check.lines) assert.ok(text.includes(l.says), l.id);
  assert.ok(text.endsWith(check.note));
  assert.equal(await teamOvernight(depsOf(world()), "another"), null);
});
