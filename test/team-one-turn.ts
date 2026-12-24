// One turn at a time in a folder (docs/adr/0007-team-coordination-loop.md), on the engine as it is composed: from the
// moment a wake-up may go until the turn it starts is over, something holds the folder at every instant. Each path
// below is one order in which a wake-up, the session it went to, its log and its client can move. After every step
// another session's wake-up for the same folder is asked about: held while the first may be at work, and let go in
// the step after which it can't be. The same paths are run for the two other things that go by the same evidence: the
// limit on working sessions, and the session's own next wake-up. Between any two steps the engine can restart
// (team-one-turn-engine.test.ts), the computer's clock can be set back (team-one-turn-clock.test.ts), or the first
// session can move to another folder (team-one-turn-moves.test.ts).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import { TEAM_DEFAULTS, type WakeState } from "../src/api-types.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { engine, LEAD, REVIEWER2, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";

// Nobody writes a file here, so git isn't asked about the empty folder (see test/team-owes-histories.test.ts).
mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
for (const reads of ["changed", "paths", "diff"] as const) mock.method(WorkspaceSnapshots.prototype, reads, async () => []);
for (const writes of ["keep", "tidy"] as const) mock.method(WorkspaceSnapshots.prototype, writes, () => {});

const MINUTE = 60_000;
type Does = (s: Setup) => unknown;
/** What happens, the first session's wake-up after it (null: none went to it), and what does it. */
type Step = [what: string, wake: WakeState | null, does: Does];
interface Path {
  what: string;
  /** Before anything is sent: what its client says, or an old turn of it. */
  given?: Does;
  /** After each of them the first session may be at work. */
  held: Step[];
  /** After this it can't be. */
  over: Step;
  /** Its own next wake-up doesn't go then: its client is closed, or the last one still has time to be answered. */
  waits?: true;
  /** No wake-up goes to the first session: something else starts its turn. */
  unwoken?: true;
  /** No run is charged for its turn, so where that began is known only from its record on: after this step. */
  placedAfter?: number;
}

const sent: Step = ["its wake-up is sent", "sent", () => {}];
const takes: Step = ["its client begins the turn", "sent", (s) => s.takes(WORKER)];
const reads: Step = ["it reads its tasks", "answered", (s) => s.read(WORKER)];
const starts = (wake: WakeState | null = "answered"): Step => ["its log says the turn began", wake, (s) => s.marks(WORKER, "start")];
const ends = (wake: WakeState | null = "answered"): Step => [
  "its log says the turn ended",
  wake,
  (s) => {
    s.leaves(WORKER);
    s.marks(WORKER, "end");
  },
];
const goes = (wake: WakeState | null = "answered"): Step => ["its process goes", wake, (s) => s.end(WORKER, "gone").then(() => again(s, 2))];
/** Where a record of it is open, the turn records take a second look at that. */
const idle = (wake: WakeState): Step => [
  "its client is idle",
  wake,
  (s) => {
    s.leaves(WORKER);
    return again(s, 2);
  },
];
/** So long passes, with a look every five minutes. */
const waits = (minutes: number, wake: WakeState): Step => [`${minutes} minutes pass`, wake, (s) => again(s, minutes / 5, 5 * MINUTE)];
/** It is done, which nothing shows but the time. */
const silent: Step = [
  "it is done, and 10 minutes pass",
  "answered",
  (s) => {
    s.leaves(WORKER);
    return again(s, 2, 5 * MINUTE);
  },
];
async function again(s: Setup, times: number, ms = 11_000) {
  for (let i = 0; i < times; i++) {
    s.pass(ms);
    // The other session's own half hour (FOLDER_BUSY_MS) is another rule. Here it has always just begun to wait.
    s.db.prepare("UPDATE team_wakes SET folder_since = NULL WHERE state = 'waiting'").run();
    await s.timers();
  }
}
const says = (evidence: "unknown" | "running") => (s: Setup) => void s.says.set(WORKER, evidence);
/** Its last turn's log never said that it ended, and its client was found idle. */
const unended: Does = async (s) => {
  await s.begin(WORKER);
  s.leaves(WORKER);
  await again(s, 4);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM turn_records WHERE session = ? AND ended IS NULL AND idle_at IS NOT NULL").get(WORKER)!.n, 1);
};
const uncertain: Does = (s) => {
  s.answers.set(WORKER, "uncertain");
  s.shows.set(WORKER, "unknown");
};
const dismiss = (s: Setup) => s.teamWakes.dismiss(s.teamWakes.list().find((w) => w.recipient === WORKER)!.id);

/**
 * While what goes to it is proved, which is after its turn was reserved and before it leaves, a short turn of its own
 * comes and goes, and its log tells of it at once. That isn't the turn it is charged for.
 */
const between =
  (due: Does): Does =>
  (s) => {
    s.during.proof = async () => {
      if (!due(s)) return;
      s.during.proof = undefined;
      s.pass(1000);
      s.marks(WORKER, "start");
      s.pass(1000);
      s.marks(WORKER, "end");
      await s.readLogs();
      s.pass(1000);
    };
  };
const itsWakeGoes: Does = (s) => s.teamWakes.list().some((w) => w.recipient === WORKER && w.state === "sending");
/** It moves to another folder before its log says that the turn began: what holds the first one is what a run was charged for. */
const movesOn: Step = [
  "it moves to another folder",
  "answered",
  (s) => {
    mkdirSync(join(s.folder, "further"), { recursive: true });
    return s.moves(WORKER, join(s.folder, "further"));
  },
];

/** When a turn of its own began and ended that its log tells of later. */
const own = { began: 0, ended: 0 };

export const PATHS: Path[] = [
  { what: "it reads its tasks before the engine has read that its turn began", held: [sent, takes, reads, starts()], over: ends() },
  { what: "the engine reads that its turn began first", held: [sent, takes, starts("sent"), reads], over: ends() },
  { what: "it never reads its tasks", held: [sent, takes, starts("sent")], over: ends("unanswered") },
  {
    what: "its turn is read from its log only once it is over",
    held: [sent, takes, reads],
    over: [
      "its log tells of the whole turn",
      "answered",
      (s) => {
        s.marks(WORKER, "start", Date.now() - 4000);
        return ends()[2](s);
      },
    ],
  },
  { what: "its log never tells of the turn, and its client is idle after it", held: [sent, takes, reads], over: idle("answered") },
  { what: "it took the wake-up and read nothing, and its log never tells of the turn", held: [sent, takes], over: idle("sent"), waits: true },
  {
    what: "nothing ever shows that it took the wake-up, but it read its tasks",
    held: [sent, reads],
    over: ["its client has been idle since", "answered", (s) => s.pass(11_000)],
  },
  { what: "its process goes before its log tells of the turn", held: [sent, takes, reads], over: goes(), waits: true },
  { what: "its process goes before it reads anything", held: [sent, takes], over: goes("sent"), waits: true },
  { what: "its process goes within the turn", held: [sent, takes, reads, starts()], over: goes(), waits: true },
  {
    what: "its client says nothing, and its log never tells of the turn",
    given: says("unknown"),
    held: [sent, takes, reads, waits(25, "answered"), reads, waits(25, "answered")],
    over: silent,
  },
  {
    what: "its client says only that it is there, and its log never tells of the turn",
    given: says("running"),
    held: [sent, takes, reads, waits(25, "answered")],
    over: silent,
  },
  {
    what: "its client says nothing, and its log never tells of the turn's end",
    given: says("unknown"),
    held: [sent, takes, reads, starts(), waits(25, "answered")],
    over: silent,
  },
  {
    what: "its client is idle, and its log never tells of the turn's end",
    held: [sent, takes, reads, starts()],
    over: idle("answered"),
  },
  { what: "nobody takes the wake-up", held: [sent, waits(25, "sent")], over: waits(10, "unanswered") },
  {
    what: "it takes the wake-up late, and works on past the time to answer it",
    held: [sent, waits(25, "sent"), takes, waits(25, "unanswered"), starts("unanswered")],
    over: ends("unanswered"),
  },
  {
    what: "it takes the wake-up late, reads its tasks after the time to answer it, and its log is behind",
    held: [sent, waits(25, "sent"), takes, waits(10, "unanswered"), ["it reads its tasks", "unanswered", (s) => s.read(WORKER)], starts("unanswered")],
    over: ends("unanswered"),
  },
  {
    what: "nobody can tell whether the wake-up arrived, and it did",
    given: uncertain,
    held: [["its wake-up is sent", "uncertain", () => {}], ["its client begins the turn", "sent", (s) => s.takes(WORKER)], reads, starts()],
    over: ends(),
  },
  {
    what: "nobody can ever tell whether the wake-up arrived",
    given: uncertain,
    held: [["its wake-up is sent", "uncertain", () => {}], waits(25, "uncertain")],
    over: waits(10, "uncertain"),
    waits: true,
  },
  {
    what: "nobody can tell whether the wake-up arrived, and the owner dismisses it",
    given: uncertain,
    held: [["its wake-up is sent", "uncertain", () => {}]],
    over: [
      "the owner takes the task from it and dismisses the wake-up",
      "uncertain",
      (s) => {
        // (Otherwise what it was for goes out again at once, to the same session.)
        s.teamRuns.setAgent(s.idsOf(s.teamRuns.openRun(s.project)!.id).one!, null);
        dismiss(s);
      },
    ],
    waits: true,
  },
  {
    what: "the wake-up the owner dismissed did arrive",
    given: uncertain,
    held: [
      ["its wake-up is sent", "uncertain", () => {}],
      [
        "the owner dismisses it, and its client begins the turn",
        "uncertain",
        (s) => {
          dismiss(s);
          s.takes(WORKER);
        },
      ],
      ["it reads its tasks", "uncertain", (s) => s.read(WORKER)],
      starts("uncertain"),
    ],
    over: ends("uncertain"),
  },
  {
    what: "the wake-up turns out never to have arrived",
    held: [sent],
    over: ["its client says it refused it", "refused", (s) => s.shows.set(WORKER, { failed: "It was full." })],
  },
  { what: "an old turn of it has no recorded end", given: unended, held: [sent, takes, reads, starts()], over: ends() },
  {
    what: "an old turn of it has no recorded end, and its log never tells of the new one",
    given: unended,
    held: [sent, takes, reads, ["something is written beside its log", "answered", (s) => s.writesLog(WORKER)]],
    over: idle("answered"),
  },
  {
    what: "a turn of it that counted as over goes on, and takes the wake-up",
    given: async (s) => {
      says("unknown")(s);
      await s.begin(WORKER);
      // A long call within the turn, of which nothing is written.
      s.leaves(WORKER);
      await again(s, 8, 5 * MINUTE);
    },
    held: [sent, takes, reads],
    over: ends(),
  },
  // A turn of its own that nobody had noticed when the wake-up was handed over: the wake-up starts another after it.
  ...([undefined, "running"] as const).map(
    (client): Path => ({
      what: `a turn of its own had just begun, which ${client ? "its client can't say is over" : "its client then says is over"}`,
      given: (s) => {
        if (client) says(client)(s);
        s.during.handoff = (to) => {
          if (to !== WORKER) return;
          s.marks(WORKER, "start", Date.now() - 5);
          s.busy(WORKER);
          s.during.handoff = undefined;
        };
      },
      held: [sent, reads, ["that turn ends", "answered", ends()[2]], ["its client begins the wake-up's turn", "answered", takes[2]], starts()],
      over: ends(),
    }),
  ),
  {
    what: "a turn of its own had just begun, and its log tells of that only after its client began the wake-up's",
    given: (s) => {
      s.during.handoff = (to) => {
        if (to !== WORKER) return;
        s.busy(WORKER);
        s.during.handoff = undefined;
        own.began = Date.now() - 5;
      };
    },
    held: [
      sent,
      [
        "that turn ends",
        "sent",
        (s) => {
          s.leaves(WORKER);
          own.ended = Date.now();
        },
      ],
      ["its client begins the wake-up's turn", "sent", takes[2]],
      [
        "its log tells of the turn before",
        "sent",
        (s) => {
          s.marks(WORKER, "start", own.began);
          s.marks(WORKER, "end", own.ended);
        },
      ],
      reads,
      starts(),
    ],
    over: ends(),
  },
  {
    what: "a turn of its own came and went between the reservation and the handoff",
    given: between(itsWakeGoes),
    held: [sent, takes, reads, starts()],
    over: ends(),
  },
  {
    what: "a turn of its own came and went between the reservation and the handoff, and it moves on before its log tells of the wake-up's",
    given: between(itsWakeGoes),
    held: [sent, takes, reads, movesOn, starts()],
    over: ends(),
  },
  {
    what: "a turn of its own came and went between the reservation and the handoff, and its log never tells of the wake-up's",
    given: between(itsWakeGoes),
    held: [sent, takes, reads],
    over: idle("answered"),
  },
  {
    what: "a turn of its own came and went between the reservation and the handoff of another session's message, and it moves on",
    unwoken: true,
    given: async (s) => {
      between(() => true)(s);
      await s.say(LEAD, WORKER);
      assert.equal(s.during.proof, undefined, "the delivery was being proved");
      s.takes(WORKER);
      await s.read(WORKER);
      await movesOn[2](s);
    },
    held: [["it has read its tasks", null, () => {}], starts(null)],
    over: ends(null),
  },
  {
    what: "nobody knows which folder it works in, and the owner wrote to it",
    unwoken: true,
    placedAfter: 1,
    given: async (s) => {
      s.unplaces(WORKER);
      await s.say("owner", WORKER);
      s.takes(WORKER);
      await s.read(WORKER);
    },
    held: [["it has read its tasks", null, () => {}], starts(null)],
    over: ends(null),
  },
  // What starts its turn isn't a wake-up: the owner's message, or another session's.
  ...(["owner", LEAD] as const).map(
    (from): Path => ({
      what: `it was ${from === "owner" ? "the owner" : "another session"} who wrote to it`,
      unwoken: true,
      ...(from === "owner" && { placedAfter: 1 }),
      given: async (s) => {
        await s.say(from, WORKER);
        s.takes(WORKER);
        await s.read(WORKER);
      },
      held: [["it has read its tasks", null, () => {}], starts(null)],
      over: ends(null),
    }),
  ),
];

/** What goes by the evidence that the first session may be at work. */
export const RULES = {
  /** Another session's wake-up in the same folder. */
  folder: { limits: TEAM_DEFAULTS, hold: "folder-busy", heldBy: WORKER },
  /** Another session's wake-up in another folder, with one session at work allowed. */
  "working sessions": { limits: { ...TEAM_DEFAULTS, workingSessions: 1 }, hold: "sessions-working", heldBy: null },
  /** Its own next wake-up. */
  "the session itself": { limits: TEAM_DEFAULTS, hold: null, heldBy: null },
} as const;

/** What comes between two steps. Before the first, `after` is -1. */
export interface Between {
  what: string;
  comes(after: number): boolean;
  does(s: Setup): unknown;
  /** The clock was set back. What can't be told by the times then holds on, and says so, for half an hour at most. */
  clock?: true;
  /** It is a sign of life itself, after which a session of which nothing else is known counts for another half hour. */
  sign?: true;
}

/** Goes along the path, and asks after every step, and after what comes between, whether the first session still holds. */
export async function follow(path: Path, rule: keyof typeof RULES, between?: Between) {
  const { limits, hold, heldBy } = RULES[rule];
  const s = await engine({ limits });
  try {
    const elsewhere = (name: string) => {
      mkdirSync(join(s.folder, name), { recursive: true });
      return s.moves(`test:${name}`, join(s.folder, name));
    };
    for (const name of ["lead", "reviewer", "reviewer2", "other", ...(rule === "folder" ? [] : ["worker2"])]) await elsewhere(name);
    const run = s.start();
    await s.propose(run, [...(path.unwoken ? [] : [task("one")]), task("two", { agent: WORKER2, reviewer: REVIEWER2 })]);
    await s.quiet();
    // It last read its tasks in a turn that its log tells of.
    await s.turn(WORKER, s.read);
    await path.given?.(s);
    const done: string[] = [];
    let back = false;
    let sign = false;
    const comes = async (after: number) => {
      if (!between?.comes(after)) return false;
      await between.does(s);
      done.push(between.what);
      back ||= between.clock === true;
      sign ||= between.sign === true;
      return true;
    };
    await comes(-1);
    const from = s.dispatched.length;
    s.decide(run, "approve");
    await s.workClaims.teamSettled();
    await s.read(LEAD);
    const went = (to: string) => s.dispatched.slice(from).filter((d) => d.to === to).length;
    // Its own last read is from before the clock was set back. Where its client says nothing, it may still be in that turn.
    if (back && !path.unwoken) {
      for (let n = 0; n < 10 && !went(WORKER); n++) await again(s, 1, n ? 5 * MINUTE : 1);
      assert.deepEqual([went(WORKER), rule === "the session itself" ? 0 : went(WORKER2)], [1, 0], `${path.what}: its wake-up goes first`);
    }
    let asked = 0;
    /** Once its turn is over: how often it had been woken by then. Woken again, it begins a new hold, and the other's try is stopped at the last look. */
    let wokenBy = Number.POSITIVE_INFINITY;
    /** After the engine's next pass: whether what waits for the first session still does. */
    const holds = async () => {
      s.pass(1000);
      // Its own half hour is another rule (FOLDER_BUSY_MS): here it has just begun to wait.
      s.db.prepare("UPDATE team_wakes SET folder_since = NULL WHERE state = 'waiting'").run();
      if (rule === "the session itself" && asked) {
        const offer = s.offerOf(s.idsOf(run).one!)!;
        s.teamWakes.arise({ reason: "task-offered", subject: offer, task: s.idsOf(run).one! }, WORKER, run, { attempt: `again-${asked}` });
      }
      asked++;
      await s.timers();
      if (rule === "the session itself") return went(WORKER) === 1;
      const waiting = s.teamWakes.list().find((w) => w.recipient === WORKER2 && w.state === "waiting");
      assert.equal(went(WORKER2), waiting ? 0 : 1);
      if (waiting && went(WORKER) <= wokenBy) assert.deepEqual([waiting.hold, waiting.heldBy], [hold, heldBy], "it says what it waits for");
      return waiting !== undefined;
    };
    for (const [i, [what, wake, does]] of [...path.held, path.over].entries()) {
      await does(s);
      done.push(what);
      const last = i === path.held.length;
      const at = () => `${path.what}: ${done.join(", then ")}`;
      if (!last) assert.equal(await holds(), true, at());
      else if (rule === "the session itself" || back || sign) {
        const itself = rule === "the session itself";
        // Its own next wake-up also has a minute to wait after a turn. With the clock set back, what can't be told holds
        // for half an hour after the last sign of life. (Then what it left undone may wake it first, which is a new hold.)
        wokenBy = went(WORKER);
        const released = async () => !(await holds()) || (!itself && went(WORKER) > wokenBy);
        let free = itself && path.waits === true;
        for (let n = 0; n < 9 && !free; n++) {
          free = await released();
          if (!free) s.pass(back || sign ? 5 * MINUTE : MINUTE);
        }
        assert.ok(free, `${at()}: ${JSON.stringify(s.teamWakes.list().map((w) => [w.recipient, w.state, w.hold]))}`);
      } else assert.equal(await holds(), false, at());
      // The wake-up this path is about. One that got nowhere in half an hour is asked for once more, by another.
      const first = s.dispatched.slice(from).find((d) => d.to === WORKER);
      const mine = s.teamWakes.list().find((w) => w.recipient === WORKER && w.messageId && first?.text.includes(w.id));
      if (!back && (rule !== "the session itself" || !last)) assert.equal(wake && mine?.state, wake, at());
      if (!last && (await comes(i))) assert.equal(await holds(), true, at());
    }
  } finally {
    await s.close();
  }
}
