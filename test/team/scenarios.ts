// The owner's 36 failure scenarios for unattended execution, each with the tests that prove it. This is the register:
// what holds at the start, what must happen, what recovers it, how it must end, and which tests assert that.
// `npm run team:scenarios` runs exactly these tests and writes the evidence (test/team/scenarios-run.ts), and
// test/team/scenarios.test.ts holds the register to the test files. docs/team-rehearsal.md, "The 36 scenarios".
//
// To add a proof: read the test's body, and say in `shows` what it asserts, not what its title promises. A scenario is
// proven only when all of its expected behaviour is asserted by a test that ran. What no test asserts yet is named in
// `missing`, and a scenario with an entry there is never reported as passed, however many of its tests pass.
import "./homes.ts";

/** One top-level test that asserts a part of a scenario. */
export interface Proof {
  file: string;
  /** Its full name, as it runs. */
  test: string;
  /** What its body asserts of this scenario. */
  shows: string;
  /** The file whose code declares it, where that isn't the file that runs it. */
  declaredIn?: string;
}

export interface Scenario {
  n: number;
  title: string;
  initial: string;
  expected: string;
  recovery: string;
  final: string;
  tests: Proof[];
  /** What is expected and no test shows yet, each with its number in the list of gaps of 1 January 2027, if it has one. */
  missing?: Array<{ gap: string | null; what: string }>;
  /** What can't be seen or tested here at all. It is printed with the result. */
  limits?: string[];
}

const T = "test/team/";
const proof = (file: string, test: string, shows: string): Proof => ({ file, test, shows });

const STREAMS = "Overnight: two workstreams run at once on their own turns, and what one may do is nothing the other may";
const WHOLE = "Team rehearsal: one goal and one approval lead to three dependent tasks implemented, reviewed and completed";
const THIRD_NIGHT =
  "Overnight: a third night, in which the leader goes away, a review is held and ruled on, a worker is delegated across a restart and a wait ends at its CI result, as the check before it said";
const IDLE_ARBITER =
  "Overnight: the third night with an arbiter that has no work of its own: the run wakes it once, as the owner allowed, and it rules on the held review";
const STANDBY = "Team autonomy: a run whose leader is gone goes to the owner's standby, with its plan, tasks and history as they were";
const SUCCESSOR =
  "Succession: where the owner allows it, the run passes to a session that knows its work and can lead it, with its plan, tasks, turns and deadline as they were";
const TWO_ROUNDS =
  "Review rounds, on: two rounds without progress hold the task for its leader, who resumes once and then asks an arbiter, whose ruling approves nothing";
const ANY_COMMIT = "Team: the engine stops at any of its commits, and nothing is lost, sent twice or charged twice";
const AT_TURN_LIMIT = "Team rehearsal: at the turn limit nothing more is sent, and a raised limit lets the run finish";
const LIMIT_OVER = "a worker whose turns end at a usage limit is asked again later and is listed for nobody; once it can work, it goes on by itself";
const STOPPED_STAYS =
  "a worker that is there but stopped keeps its task unless the policy says otherwise; then a listed one is named after the grace time, and not one the same provider stops";
const LOW_DISK = "a wake-up waits while little disk space is free, says so, and goes once there is some";
const OWN_REASONS = "too many sessions working, low memory, billing and access each hold a wake-up with their own reason";
const UNCERTAIN = "an uncertain handoff is never repeated, and holds later wake-ups until the recipient reads its tasks";
const MACHINE_THEN_REAL =
  "Team background: a worker that heard of a machine's failure is woken once when the same check then really fails, with restarts in between";
const CHECKS_FOLLOW =
  "Team background: what the checks say follows the task: to the leader while nobody holds it, then to its next holder, which takes the branch over";
const UNHEARD = "Team background: a failure whose message may not have reached its worker is never sent there again, and the leader is woken for it once";
const blockedForGood = (how: string, shows: string) =>
  proof(`${T}sessions.test.ts`, `Team rehearsal: a worker is blocked for good, ${how}: a few turns, and it is the owner's`, shows);
const impossible = (how: string, shows: string) =>
  proof(
    "test/team-impossible-engine.test.ts",
    `under a policy a task whose worker ${how} is the owner's with why, and the tasks beside it are done`,
    `${shows} Nobody is asked for it again in the eight hours after that.`,
  );
const readsOnly = (role: string) =>
  proof(
    "test/team-owed-engine.test.ts",
    `${role}: reads and ends its turn, every time: two turns, then listed, and nothing loops`,
    `A ${role} that only reads is asked twice, then its item is listed, and it costs no further turn.`,
  );

export const SCENARIOS: readonly Scenario[] = [
  {
    n: 1,
    title: "Normal autonomous execution to completion",
    initial: "The owner gives one goal, with a policy for the night, and approves the leader's plan.",
    expected: "The plan's tasks are done in order, each reviewed and completed once by the project's rule, with no step for the owner after the approval.",
    recovery: "None is needed.",
    final: "The run has ended as completed, within its turns, with a report for the owner.",
    tests: [
      proof(
        `${T}overnight.test.ts`,
        "Overnight: one goal and one approved plan, and the run ends by itself with a report for the morning",
        "The owner acts for the goal and the plan only. Every task is done, the run ends by itself, and the morning report says what happened.",
      ),
      proof(
        `${T}rehearsal.test.ts`,
        WHOLE,
        "Three dependent tasks, one sent back once and fixed, 12 turns all started by wake-ups, each task completed once by the rule.",
      ),
    ],
  },
  {
    n: 2,
    title: "Several independent workstreams at the same time",
    initial: "Two workstreams of one project, each with a leader, worker, reviewer, goal and approved plan of its own.",
    expected: "Both are at work at the same time. Neither uses the other's turns, tasks or permissions.",
    recovery: "None is needed.",
    final: "Both runs have ended as completed, each with its own tasks done by its own sessions.",
    tests: [
      proof(
        `${T}scenarios-idle.test.ts`,
        "Scenario 02: two workstreams, each in a worktree of its own, are at work at the same time: a worker of each is in a turn on its own task, and each run completes its own tasks alone",
        "At one moment both workers are inside a turn and hold a task. Each run completes its own two tasks by its own worker.",
      ),
      proof(`${T}overnight.test.ts`, STREAMS, "Each run is charged for its own turns only, and what the owner allowed one is refused to the other."),
    ],
    limits: ["Sessions that share one folder take turns there, by design. Two workstreams work at once only in folders or worktrees of their own."],
  },
  {
    n: 3,
    title: "Dependent tasks become eligible by themselves",
    initial: "A plan whose second and third task each wait for the one before.",
    expected: "The completion of a task offers the next one in the same transaction, without the owner or the leader.",
    recovery: "None is needed.",
    final: "All tasks are done, in the order of their dependencies.",
    tests: [
      proof(`${T}rehearsal.test.ts`, WHOLE, "Each completion and the next offer are one ledger transaction, and nobody asks for the next task."),
      proof(
        `${T}stops.test.ts`,
        "Team: the commit that completes a task also offers the task that waited for it, so a stop right after it finds both",
        "An engine stopped right after the completion finds the next task offered.",
      ),
    ],
  },
  {
    n: 4,
    title: "A worker crashes during implementation",
    initial: "A worker holds a task and is in a turn when its process ends.",
    expected:
      "The task isn't lost. The same session goes on when it is there again, or, where the owner allowed it, its claim ends after the grace time and another session does the task. Where its client goes on saying that it is at work, the leader and the owner are told after an hour, and the rest of the run goes on.",
    recovery: "A wake-up for the unfinished claim, or the engine's replacement of the worker under the policy.",
    final: "The task is done once, and the run completes.",
    tests: [
      proof(
        `${T}wakes.test.ts`,
        "Team rehearsal: a worker whose process ends mid-turn goes on once it is opened again, at no step for the owner",
        "The session is asked again for the claim it left, and the run finishes with two owner actions.",
      ),
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: where the owner allowed it, the claim of a worker that is gone is ended and another session does the task",
        "After the grace time the engine ends the claim, names the owner's spare worker, and the run completes.",
      ),
      proof(
        "test/team-quiet-turns-engine.test.ts",
        "a turn that shows no sign of work for an hour has its task listed, for the owner and once for the leader, also over a restart",
        "A client can go on saying that it is at work. After an hour without a sign of it the task is listed, and nothing is done to the session.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 04: a worker whose turn shows no sign of work for hours is the owner's to see while the other tasks are done, and its own goes on once that turn ends",
        "With everything a policy can allow, the turn and its claim are left alone, the other worker finishes its tasks, and the run completes once the turn is over.",
      ),
    ],
    limits: [
      "Nobody can tell a turn that hangs from one that works in silence. So its session is never replaced for that, whatever a policy allows (docs/team.md, Unfinished work).",
      "A session that shares the folder of an open turn waits up to half an hour before each of its own turns there.",
    ],
  },
  {
    n: 5,
    title: "A worker disappears before it accepts",
    initial: "A task is offered to a worker that isn't there.",
    expected: "After the grace time another session of the owner's list is named, and the task is offered to it.",
    recovery: "The engine's replacement of the worker under the policy.",
    final: "The task is done by the other session, and the run completes without the owner.",
    tests: [
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: a worker that is gone is replaced from the owner's list, and the run finishes without the owner",
        "Not before the grace time, then once for each task, only by a listed session that doesn't review it, and the run completes.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 05: a worker that is there and never takes its offer is asked twice, and under the owner's policy a listed session does the task instead",
        "One that is open and does nothing is replaced as well, where the owner allowed that, and the run completes. Without that term its task is listed.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 17: a worker that went away with a message that may have reached it is replaced, and the session named in its place does the task in the same folder",
        "So is one that went away with its offer on the way, and the run completes.",
      ),
    ],
  },
  {
    n: 6,
    title: "The leader terminates",
    initial: "A run under way whose leader's session ends.",
    expected: "The run goes, once, to a leader the owner allowed. Its plan, tasks, turns and deadline stay as they were.",
    recovery: "The engine's handoff to the owner's standby, or to a session that knows the run's work where the owner allowed that.",
    final: "The run has one leader and completes.",
    tests: [
      proof(
        `${T}autonomy.test.ts`,
        STANDBY,
        "One handoff to the owner's standby after the grace time. The plan, tasks and history are unchanged, and the run completes.",
      ),
      proof(`${T}succession.test.ts`, SUCCESSOR, "Without a standby the run goes to a session that took part in it, with its turns and deadline as they were."),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 06: a leader that went away with a message that may have reached it is replaced by the owner's standby, which answers what waited, and nothing is sent to the first one again",
        "The uncertain wake-up doesn't hold the run: the standby is told of the same blocker, answers it, and the run completes.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 06: under the owner's policy a leader that is there and silent with a message that may have reached it is replaced, and nothing is sent to the first one again",
        "The same for one that is still open but gives no sign of life, where the owner allowed that.",
      ),
      proof(
        "test/team-provider-stops.test.ts",
        "a leader that leaves a blocked worker waiting is told once more while the run is unattended, and only then counts as stopped",
        "One that is there and does nothing is told twice, and is then replaced where the owner allowed that. Its successor is told of the same worker.",
      ),
      proof(
        "test/team-provider-stops.test.ts",
        "a run is handed on from a leader its provider stops only with the term for it, and the handoff that waits says that it stopped",
        "The same for one whose provider stops it, and only with the owner's term for it.",
      ),
    ],
  },
  {
    n: 7,
    title: "A replacement leader goes on with what was authorized",
    initial: "A run under a policy has just passed to another leader.",
    expected: "The new leader does what the policy allows the run's leader, and no more. Nobody's permission passes to it by itself.",
    recovery: "None after the handoff.",
    final: "The run completes under the new leader.",
    tests: [
      proof(`${T}overnight.test.ts`, THIRD_NIGHT, "After the handoff the new leader has a held review ruled on by an arbiter, and the run ends by itself."),
      proof(`${T}autonomy.test.ts`, STANDBY, "The standby answers what waits for the leader, under the same plan and policy."),
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: a standby leads its own run and nothing else in the project",
        "Its role reaches the run's three tasks. Its call to offer another task of the project is refused.",
      ),
      proof(
        `${T}delegation-succession.test.ts`,
        "Delegation: where the owner ticked it, the session the policy makes the leader takes the worker under the same delegation, and the former leader is refused when it returns",
        "The new leader takes a worker under the same delegation, with its end and bounds as they were. The former one is refused under either designation.",
      ),
      proof(
        `${T}delegation-succession.test.ts`,
        "Delegation: without the tick it ends with its leader, also where the run's own policy names the next one",
        "Nothing passes on by itself: without the owner's word the delegation is over.",
      ),
      proof(
        `${T}delegation-succession.test.ts`,
        "Delegation: a leader the owner names doesn't get it, ticked or not, and neither does anybody once the policy is withdrawn",
        "It goes only to the session that the policy itself makes the leader.",
      ),
      proof(
        `${T}overnight.test.ts`,
        "Overnight: the third night with a leader that goes away before it took a worker: the delegation goes on with the one the policy names, as the owner ticked, and that one takes the worker",
        "The same inside a whole night, which ends with every task done and nothing for the owner.",
      ),
    ],
    limits: [
      "Where the project has every claim wait for the owner (Ask), so does the claim of a worker the new leader takes under a delegation (docs/team-overnight.md, Limits).",
    ],
  },
  {
    n: 8,
    title: "The reviewer is unavailable",
    initial: "Finished work waits for a review, and its reviewer is gone, was never named, or can't be taken up again.",
    expected: "Another reviewer the owner allowed is named. What the first one found stays on record, and no work is completed unreviewed.",
    recovery: "The engine's choice of a reviewer under the policy.",
    final: "The task is reviewed by the other session and completed once.",
    tests: [
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: a named reviewer that is gone is replaced, and what it found before stays on record",
        "The second reviewer decides, and the first one's change request is still shown.",
      ),
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: a proposal nobody is asked to review gets a reviewer the owner designated, another provider's first",
        "A proposal without a reviewer gets a designated one, and the task completes.",
      ),
      proof(
        `${T}headless-review.test.ts`,
        "Headless review: a reviewer session that can't be taken up again is replaced under the owner's policy, and the record says why",
        "The same session is tried first. The reason it couldn't go on is kept with the replacement.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 08: a reviewer that is there and silent with a request that may have reached it is replaced after the grace time, and the other one decides",
        "It was asked once, and is never asked again. The other reviewer approves, and the run completes.",
      ),
    ],
  },
  {
    n: 9,
    title: "Two reviewers disagree",
    initial: "One reviewer approves a proposal and another asks for changes to it.",
    expected:
      "Where a task names its reviewer, only that one can give a verdict. Where the owner names another or none is named, both verdicts are on record and the latest counts. No task is completed on a verdict that doesn't count.",
    recovery: "The worker corrects the work, or the reviewer that counts approves it.",
    final: "Each task is completed once, on a verdict that counts.",
    tests: [
      proof(
        `${T}scenarios-reviews.test.ts`,
        "Scenario 09: the reviewer a task names approves, and the other would ask for changes: only the named one can give a verdict, and its verdict alone decides",
        "The other reviewer's attempt is refused and changes nothing. The named one's approval completes the task.",
      ),
      proof(
        `${T}scenarios-reviews.test.ts`,
        "Scenario 09: the reviewer a task names asks for changes, and the other would approve: only the named one can give a verdict, and its verdict alone decides",
        "The other reviewer can't approve the work away. It is corrected, and the named one approves it.",
      ),
      proof(
        `${T}scenarios-reviews.test.ts`,
        "Scenario 09: the named reviewer approves and the next one the owner names asks for changes: the first approval completes nothing, both are shown, and the work is corrected first",
        "The owner names another reviewer: the earlier approval no longer counts, and the owner's own confirmation is refused until the work is approved again.",
      ),
      proof(
        `${T}scenarios-reviews.test.ts`,
        "Scenario 09: the named reviewer asks for changes and the next one the owner names approves: the task completes on the second's word, once, and the first verdict stays on record",
        "The second reviewer's approval completes the task once. Both verdicts are shown with which one counts.",
      ),
      proof(
        `${T}scenarios-reviews.test.ts`,
        "Scenario 09: a task that names no reviewer, where one asks for changes and another approves the same proposal: both are on record, and the latest completes it once",
        "With nobody named, a second reviewer's approval of the unchanged proposal counts over the first one's change request.",
      ),
      proof(
        `${T}overnight.test.ts`,
        IDLE_ARBITER,
        "A review that goes round without progress is held, goes to an arbiter that has nothing else to do, and is ruled on with nobody there.",
      ),
    ],
    limits: ["A second reviewer's refused attempt on a task that names another is answered to that session and shown to nobody else."],
  },
  {
    n: 10,
    title: "The arbiter is idle when arbitration is requested",
    initial:
      "A review is held after rounds without progress, and the leader asks an arbiter that has nothing to do. The owner lets the run pay for waking an arbiter.",
    expected: "The arbiter is woken for the request, once, and rules. The leader is told of the ruling, or that the request ran out.",
    recovery: "A wake-up to the arbiter.",
    final: "The hold is over, and the task goes on to a verdict of its reviewer.",
    tests: [
      proof(
        `${T}review-rounds.test.ts`,
        TWO_ROUNDS,
        "Once the arbiter has a turn, its ruling ends the hold and approves nothing, and the reviewer's own verdict completes the task. The turn is given by the test.",
      ),
      proof(
        "test/team-arbiter-wakes.test.ts",
        "single: an idle arbiter is woken once for what it was asked, on a turn of the run that asked, and the ruling wakes the leader",
        "One wake-up and one turn of the run that asked. The arbiter isn't asked a second time, and its ruling wakes the leader once.",
      ),
      proof(
        "test/team-arbiter-wakes.test.ts",
        "a request nobody rules on lapses by the engine's own pass, with nobody calling, and the leader is told once",
        "The request ends at its time, the leader is woken for that once, and it may ask again.",
      ),
      proof(
        "test/team-arbiter-wakes.test.ts",
        "a restart with a request open loses nothing and sends nothing twice",
        "An engine stopped before and after the send wakes the arbiter once.",
      ),
      proof(
        `${T}overnight.test.ts`,
        IDLE_ARBITER,
        "The same in a whole night: the arbiter's only turn comes from the run, its ruling ends the hold, and the run completes with nobody there.",
      ),
    ],
    limits: ["Without the owner's word in the run's policy nobody wakes an arbiter. It then rules when it has a turn anyway."],
  },
  {
    n: 11,
    title: "The coordinator is idle when a decision is requested",
    initial: "The owner allowed a run to wake the project's coordinator. Its leader asks for a decision while the coordinator is idle.",
    expected: "The coordinator is woken once, on a turn of the run that asked, and its answer wakes that leader.",
    recovery: "A wake-up to the coordinator.",
    final: "The request is answered, and the leader has the answer.",
    tests: [
      proof(
        "test/team-coordinator-wakes.test.ts",
        "a leader's request wakes the coordinator once, on a turn of the run that asked, and the answer wakes that leader",
        "Two requests, one wake-up, one turn of the asking run and none of the other. Both answers reach the leader with one wake-up.",
      ),
      proof(
        "test/team-coordinator-wakes.test.ts",
        "a restart between the event and the send loses nothing and sends nothing twice",
        "An engine stopped between the request and the send wakes the coordinator once after it is back.",
      ),
    ],
  },
  {
    n: 12,
    title: "Two agents wait for each other",
    initial: "Two workers each report that they are blocked by the other's task.",
    expected: "The circle is found from the report that closes it, and somebody who can break it is told.",
    recovery: "The leader's, or the owner's, word to one of them.",
    final: "Both tasks go on and are completed.",
    tests: [
      proof(
        `${T}sessions.test.ts`,
        "Team rehearsal: two sessions blocking each other are shown to the leader and the owner",
        "Both see the circle, the leader's two messages break it in a turn it has for another reason, and the run completes.",
      ),
      proof(
        "test/team-blockers-engine.test.ts",
        "tasks whose workers wait for each other are the owner's from the report that closed the circle, and the leader's again once it is broken",
        "The circle is listed at once, and the listing ends when it is broken.",
      ),
      proof(
        "test/team-circles-engine.test.ts",
        "under the owner's policy the leader is told of a circle once, in one cause, and its answer to one of the workers gets both tasks done",
        "With the owner away the leader is woken for the circle itself, once and also over a restart, and its one message gets both tasks completed.",
      ),
      proof(
        "test/team-circles-engine.test.ts",
        "a leader that was told of a circle twice and ends its turns without an answer leaves it to the owner",
        "A leader that does nothing is told twice at the most. Then both tasks are the owner's.",
      ),
      proof(
        "test/team-circles-engine.test.ts",
        "without a policy a circle is the owner's at once, and is written nowhere else",
        "Without a policy it is the owner who is told.",
      ),
    ],
  },
  {
    n: 13,
    title: "A reply arrives during another active turn",
    initial: "A worker asked its leader something, and is in a turn on another task when the answer is sent.",
    expected: "The answer waits for the turn to end, is delivered once, and starts one turn.",
    recovery: "The delivery after the turn.",
    final: "Both tasks are done.",
    tests: [
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 13: the leader's answer arrives while its worker is in another task's turn: it waits for that turn to end, starts the next one once, and both tasks finish",
        "The message is queued during the turn, delivered once after it, and both tasks complete.",
      ),
      proof(
        "test/team-blockers-engine.test.ts",
        "a leader's reply that waits for the worker's turn to end is followed by a wake-up a minute after it was handed over, and the leader isn't told of the blocker meanwhile",
        "While the answer waits nobody is asked about the blocker again.",
      ),
      proof(
        "test/pull-replies.test.ts",
        "pull: mid-turn the reply waits as retrievable, get_replies hands it over framed, and nothing is dispatched later",
        "A reply the session collects in its turn isn't delivered again.",
      ),
    ],
  },
  {
    n: 14,
    title: "A reply is already there while the agent goes on waiting",
    initial: "The answer to a worker's question is there, and the worker ends its turn as blocked without reading it.",
    expected: "The engine delivers it once the turn has ended. The worker doesn't wait for something that is there.",
    recovery: "The engine's own delivery.",
    final: "The task goes on and is done.",
    tests: [
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 14: the answer is there before its worker says it is blocked, and the worker never collects it: the engine delivers it once as the turn ends, and the work goes on",
        "One delivery right after the turn, and the run completes.",
      ),
      proof(
        "test/pull-replies.test.ts",
        "pull: when the turn ends without a pull, the follower dispatches natively exactly once",
        "A reply that was asked for as pull and not collected is delivered once when the turn ends.",
      ),
    ],
  },
  {
    n: 15,
    title: "The engine restarts during active execution",
    initial: "A run under way, with turns running, when the engine stops.",
    expected:
      "Nothing is lost, sent twice or charged twice. What a turn changed is measured over the stop. Where the earlier engine wrote nothing down to go by, it is left to the owner.",
    recovery: "The engine reads its ledger and the agents' logs when it starts, and goes on with the looks and measurements that were under way.",
    final: "The run completes, and the owner is asked for nothing.",
    tests: [
      proof(`${T}stops.test.ts`, ANY_COMMIT, "A stop at each of a fixed selection of the run's ledger commits, each run to its end."),
      proof(
        `${T}rehearsal.test.ts`,
        "Team rehearsal: an engine stopped and started again after every step loses nothing and asks the owner for nothing",
        "More than 12 restarts, the same end, two owner actions.",
      ),
      proof(
        `${T}rehearsal.test.ts`,
        "Team rehearsal: the engine stops mid-turn and the run goes on after a restart (it is back before the turn's next call)",
        "The run completes by itself. What the cut-off turn changed is on record as that turn's.",
      ),
      proof(
        `${T}rehearsal.test.ts`,
        "Team rehearsal: the engine stops mid-turn and the run goes on after a restart (it is away until the turn is over)",
        "The same, with the turn's end read from its log later.",
      ),
      {
        ...proof(
          `${T}restarts-in-turns.test.ts`,
          "Team rehearsal: the engine restarts between any two steps and inside turns, and the run ends as it would have (seed 4)",
          "Stops at random points, inside turns too, and the run ends as without them.",
        ),
        declaredIn: `${T}restless.ts`,
      },
      proof(
        "test/team-baselines-restart.test.ts",
        "a turn that goes on over the engine's end is compared and measured from before it began, and its task completes",
        "A stop inside the worker's turn. What is the owner's stays the owner's, in the file's other tests.",
      ),
      proof(
        "test/team-baselines-restart.test.ts",
        "what is the owner's stays the owner's over a restart: done before it, while no engine ran, after it, and also where it was put back",
        "A deletion or a change of a file on the owner's list is never lost in a stop.",
      ),
    ],
  },
  {
    n: 16,
    title: "The engine restarts during a review",
    initial: "A reviewer has taken a review and given no verdict when the engine stops.",
    expected: "The review is still its reviewer's. There is one review and one verdict.",
    recovery: "The engine starts again.",
    final: "The task is completed on that verdict, and the run completes.",
    tests: [
      proof(
        `${T}scenarios-reviews.test.ts`,
        "Scenario 16: the engine stops between a review and its verdict, and is back before the verdict: one review, one verdict, and the run finishes",
        "The verdict is taken under the review from before the stop.",
      ),
      proof(
        `${T}scenarios-reviews.test.ts`,
        "Scenario 16: the engine stops between a review and its verdict, and is away until the reviewer's turn is over: one review, one verdict, and the run finishes",
        "The reviewer is asked again, goes on with the same review and decides once.",
      ),
    ],
  },
  {
    n: 17,
    title: "The engine restarts during message delivery",
    initial: "The engine stops after something was handed to an agent's client and before the result is recorded.",
    expected:
      "It is never sent again while its arrival is uncertain. The session's own log settles it where it arrived. Where nothing does, a session that is there waits for the owner, who is told, and the others work on. One that is gone is replaced under the policy, and so is one that is there and silent, where the owner allowed that. News of a check goes to the leader instead.",
    recovery: "The session's log, another session under the policy, or the owner, who is shown the uncertain delivery.",
    final: "The run goes on without a second copy.",
    tests: [
      proof(
        `${T}wakes.test.ts`,
        "Team rehearsal: the engine stops right after a wake-up was sent, and never sends it again (the session has it)",
        "The log settles it, and the run finishes with two owner actions.",
      ),
      proof(
        `${T}wakes.test.ts`,
        "Team rehearsal: the engine stops right after a wake-up was sent, and never sends it again (it never arrived, and the owner dismisses it)",
        "The owner's dismissal lets a new wake-up go for the same offer.",
      ),
      proof(
        `${T}stops.test.ts`,
        "Team: the engine stops right after anything reaches an agent's client, before it records that, and nothing is lost",
        "Each wake-up, the leader's message and the owner's reply, each with a stop right after it, and no second copy.",
      ),
      proof(
        `${T}harness.test.ts`,
        "the engine stopping right after a delivery was handed over: nothing is sent again, and the session's own log settles it",
        "The same for an ordinary message, without Team.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 17: a wake-up that may not have reached a session that is there is named to the owner and never sent again, and the work of the others goes on meanwhile",
        "The unattended check names the session and its task. The two tasks of the other worker are completed in the same folder, and the owner's word lets the third go on.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 17: a worker that went away with a message that may have reached it is replaced, and the session named in its place does the task in the same folder",
        "Where the session is gone nothing waits for the owner, and the run completes.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 17: under the owner's policy a worker that is there and silent with an offer that may have reached it is replaced, and can't take the task any more",
        "Each session gets one prompt. What reaches the first one late finds nothing to take, and the run completes.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 17: a worker that reads its tasks before half an hour is over keeps an offer that may not have reached it, and a turn of it that goes on is no silence",
        "Nobody is replaced, and the unattended check says what would happen.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 17: a session that is silent with a message that may have reached it is nobody's replacement",
        "Two silent workers on each other's list: both tasks go to a third one.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 17: a silent session is left alone by a pass that can't tell whether it is there, and replaced once it is known to be",
        "Nobody is replaced on what isn't known.",
      ),
      proof(`${T}background.test.ts`, UNHEARD, "News of a failed check isn't sent to the worker again either. An hour later the leader is woken for it, once."),
    ],
    limits: [
      "Only the owner can say that a wake-up to a session that is there never arrived (docs/team.md, States and holds). Until then that session gets no other, and without the policy's word for sessions that stopped its work waits.",
    ],
  },
  {
    n: 18,
    title: "A provider reaches its usage limit",
    initial: "A session's turn ends because its provider's usage limit is reached.",
    expected:
      "The session is asked again once the limit is over, or, where the owner allowed it, another one that isn't at the same limit gets the task. Nothing uses a paid route.",
    recovery: "A later wake-up, or a replacement under the policy.",
    final: "The task is done, and the run completes.",
    tests: [
      proof(
        "test/turn-records.test.ts",
        "Claude Code's log: a duration is a finished turn, the stop notice a stopped one, a failed request an error or the plan's limit",
        "The engine tells a turn that the plan's limit ended from any other failed one.",
      ),
      proof(
        "test/turn-records.test.ts",
        "Codex's rollout: a completed task finished unless it carries an error, and an aborted turn gives its reason",
        "The same for Codex's own record.",
      ),
      proof(
        "test/team-provider-stops.test.ts",
        LIMIT_OVER,
        "It is asked again after longer and longer waits, the reason is shown with the next time, and the run completes by itself.",
      ),
      proof(
        "test/team-provider-stops.test.ts",
        "a known reset is waited for, and a limit that outlasts every try is listed as any other stall",
        "A reset that the account shows is waited for. The tries are bounded, and after them the task is the owner's.",
      ),
      proof("test/team-provider-stops.test.ts", STOPPED_STAYS, "Only with the owner's term for it, and never by a session of the agent that is at its limit."),
      proof("test/team-wakes.test.ts", OWN_REASONS, "Under Subscription Only a wake-up waits while the plan is used up, and goes once it isn't."),
    ],
  },
  {
    n: 19,
    title: "A provider is temporarily unavailable",
    initial: "A session's client refuses a wake-up, or its turn ends in a provider's error.",
    expected: "The wake-up is tried again after a while, without loss or a second copy, and the work goes on when the provider is back.",
    recovery: "The engine's later attempt.",
    final: "The task is done, and the run completes.",
    tests: [
      proof(
        "test/team-wakes.test.ts",
        "a definite refusal never arrived: the turn comes back, and the same causes wait a while before they are tried again",
        "A refused wake-up costs no turn and is tried again later.",
      ),
      proof("test/team-wakes.test.ts", UNCERTAIN, "One whose arrival is uncertain isn't repeated."),
      proof(
        "test/team-provider-stops.test.ts",
        "a worker whose turns end at a provider's error is asked again later and is listed for nobody; once it can work, it goes on by itself",
        "Asked again after a minute, then two, four and eight, with the reason shown, and the run completes by itself.",
      ),
      proof(
        "test/team-provider-stops.test.ts",
        "a restart changes nothing of when a stopped session is asked again",
        "The next time it is asked is on record, and is kept over a restart.",
      ),
    ],
  },
  {
    n: 20,
    title: "A context window runs out",
    initial: "A worker holds a task with a checkpoint when its turn ends because its context is full, or its client compacts the conversation.",
    expected: "The turn is read as over. The session keeps its claim, its checkpoint and its place in the run, and is asked again.",
    recovery: "A wake-up for the unfinished claim.",
    final: "The same session finishes the task, and the run completes.",
    tests: [
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 20: a worker whose turn ends in such an error keeps its claim, its checkpoint and its place in the run, is asked again, and finishes",
        "The same claim, its checkpoint on record, one more wake-up, and the run completes.",
      ),
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 20: a turn of claude's that its context limit ended is read as over, as an error like any other",
        "The end is seen in Claude Code's log.",
      ),
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 20: a turn of codex's that its context limit ended is read as over, as an error like any other",
        "The end is seen in Codex's rollout.",
      ),
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 20: a turn of grok's that its context limit ended is read as over, with nothing said of how",
        "The end is seen in Grok's log, without a reason.",
      ),
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 20: a turn of deepseek's that its context limit ended is read as over, with nothing said of how",
        "The end is seen in DeepSeek Harness's log, without a reason.",
      ),
      proof(
        `${T}scenarios-turns.test.ts`,
        "Scenario 20: a compaction is no turn's start and no turn's end, where a client writes one down",
        "A compaction inside a turn leaves the turn open.",
      ),
    ],
    limits: [
      "The engine can't tell a full context from any other error, for any agent, and it never learns that a session's context was compacted.",
      "For Antigravity and Muse the engine reads no end of a turn from a log, so there it sees only that the session is idle.",
      "The log lines in these tests are made up after each client's format. No real session was driven into its limit.",
      "A session that lost its context is shown its claim and progress by list_tasks, and not its own earlier notes. Its leader sees the latest one.",
    ],
  },
  {
    n: 21,
    title: "CI shows a genuine regression",
    initial: "A worker's branch is pushed, and a check fails that passed before.",
    expected:
      "The worker is told once, with what failed, and the corrected commit's run settles it. A failed check the worker reports holds the task's completion.",
    recovery: "The worker's corrected commit.",
    final: "The checks pass, and the task is completed.",
    tests: [
      proof(
        "test/development-ci.test.ts",
        "a regression is told to its worker once, with what failed, and is verified by a run of the next commit",
        "One notice with the failed job, and the finding ends with the passing run.",
      ),
      proof(
        `${T}background.test.ts`,
        "Team background: a failed check adds no Team wake-up to development coordination's own word, and the wait ends when the corrected commit passes",
        "One wake-up for the failure and one for the corrected commit.",
      ),
      proof(
        "test/team-verification.test.ts",
        "an approved failed verification holds the chain until a replacement proposal earns its own review",
        "Work whose report names a failed check isn't completed by an approval, and the next task isn't offered.",
      ),
      proof(
        `${T}background.test.ts`,
        MACHINE_THEN_REAL,
        "The same check failed for the machine before. Its real failure still starts one turn of its worker, and only one.",
      ),
      proof(
        `${T}background.test.ts`,
        CHECKS_FOLLOW,
        "The failure goes to whoever has the task now: the leader while nobody holds it, then its next holder, and not the session that had it.",
      ),
    ],
    limits: [
      "The project's rule doesn't read a hosted check's result. An approved task whose report names no failed check is completed while its branch's check fails.",
    ],
  },
  {
    n: 22,
    title: "CI fails for its infrastructure",
    initial: "A check fails for a reason that isn't in the commit.",
    expected: "The worker isn't blamed. The check is run again within the limit, and somebody is told when that doesn't help.",
    recovery: "Another run of the same commit.",
    final: "The checks pass, or the owner knows that they can't.",
    tests: [
      proof(
        "test/development-ci.test.ts",
        "flaky, infrastructure and pre-existing failures aren't the worker's",
        "Each kind is told apart, the worker is asked to correct none of them, and the leader is told of the infrastructure's once.",
      ),
      proof(
        "test/development-ci.test.ts",
        "a failure is run again first where the owner allows it, and only as often",
        "Nobody is told before the second answer, and the number of reruns is the owner's.",
      ),
      proof(`${T}background.test.ts`, MACHINE_THEN_REAL, "A failure of the machine that was handed on hides nothing that comes after it."),
      proof(
        `${T}background.test.ts`,
        "Team background: work handed in whose checks say nothing wakes its leader once, also with restarts, and a result ends it",
        "Checks that never report on finished work are the leader's after an hour, once, and a result ends that.",
      ),
      proof(
        "test/development-ci.test.ts",
        "checks that can't be read for an hour are told to those who lead once, with the finished work that waits for them",
        "The same where the checks can't be read at all.",
      ),
      proof(
        `${T}background.test.ts`,
        "Team background: the session that asked for an integration is woken once when a restart cuts that short, and nothing starts it again",
        "An integration that was cut off is told once to the session that waits for it.",
      ),
    ],
  },
  {
    n: 23,
    title: "CI finishes while the responsible agent is idle",
    initial: "A worker ended its turn to wait for its branch's checks.",
    expected: "It is woken once when the result is there, also when the engine was away at that moment.",
    recovery: "A wake-up for the result.",
    final: "The worker goes on, and the result alone completes nothing.",
    tests: [
      proof(
        `${T}background.test.ts`,
        "Team background: a worker that waits on its branch's CI is woken once when the checks pass, long before the time it gave, and the result completes nothing",
        "One wake-up at the result, and the task is completed by its review.",
      ),
      proof(
        `${T}background.test.ts`,
        "Team background: a result that came while the engine was down is told after the restart, once, however often it is read again",
        "One wake-up after the restart.",
      ),
      proof(
        `${T}background.test.ts`,
        UNHEARD,
        "A failure whose notice may not have arrived isn't sent to the worker again. An hour later the leader is woken for it, once.",
      ),
      proof(
        `${T}background.test.ts`,
        "Team background: in a project with independent workstreams a failed check wakes the run's own worker, and that run pays for the turn",
        "The same where each workstream has a run of its own.",
      ),
      proof(
        `${T}background.test.ts`,
        "Team background: a worker that only says that it waits for its branch's checks is told how to, and is asked once more at the most until they end",
        "A worker that never reported its wait is woken for the result all the same.",
      ),
    ],
  },
  {
    n: 24,
    title: "Concurrent work produces a Git conflict",
    initial: "Two workers' branches change the same lines.",
    expected: "Both workers and the leader are told once. An integration leaves the conflicting branch out and goes on with the rest.",
    recovery: "A commit that settles the conflict, approved by the owner for exactly these commits.",
    final: "The branches are combined, or the conflict is on record with who has to settle it.",
    tests: [
      proof(
        "test/development-branches.test.ts",
        "both sessions and the leader are told of a conflict once, an overlap wakes nobody, and what is resolved is withdrawn",
        "One notice each, and none left once the conflict is resolved.",
      ),
      proof(
        "test/development-integration.test.ts",
        "a branch that conflicts is left out with what builds on it, and the rest goes on",
        "The other branches are integrated.",
      ),
      proof(
        "test/development-integration.test.ts",
        "a conflict is settled by a commit the owner approved, for these commits only",
        "A settlement counts for the commits it was approved for, and for no later ones.",
      ),
    ],
  },
  {
    n: 25,
    title: "A task is reassigned while its previous worker returns",
    initial: "A task has gone to another session, and the one that had it comes back and goes on.",
    expected: "Nothing the former worker sends counts. There is one claim at every moment, and a worker that returns in time keeps its task.",
    recovery: "The refusal tells the former worker that the task isn't its own.",
    final: "The task is completed once, by the session that holds it.",
    tests: [
      proof(
        `${T}reassignment.test.ts`,
        "Reassignment: what a former worker sends after the handoff is refused and completes nothing, and a careful one writes nothing",
        "Its report, wait, proposal, claim and release are each refused, and its successor completes the task.",
      ),
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: a live claim is never taken away, and a worker that comes back keeps its task",
        "A worker back within the grace time isn't replaced.",
      ),
      proof(
        `${T}background.test.ts`,
        "Team background: a result that comes after the task changed hands wakes nobody for it and completes nothing",
        "A late CI result of the former worker's wait is ignored.",
      ),
      proof(
        `${T}background.test.ts`,
        CHECKS_FOLLOW,
        "The next holder is named the branch and takes it over. The earlier one comes late, is refused, and hears of none of its checks.",
      ),
      proof(
        "test/development-tool.test.ts",
        "a branch that is registered for a task can be taken over by the session that holds that task now, and by no other",
        "Each thing the earlier session can ask of the branch is refused, before and after it was taken over.",
      ),
    ],
  },
  {
    n: 26,
    title: "A permission is revoked during execution",
    initial: "The owner revokes the access of a session in the middle of its turn.",
    expected: "It counts at once. Everything the session sends after that is refused, nobody asks it again, and nothing it did completes a task.",
    recovery: "The owner names another worker or reviewer.",
    final: "The task is done by the other session, and the run completes.",
    tests: [
      proof(
        `${T}scenarios-authority.test.ts`,
        "Scenario 26: the holder's access is revoked in the middle of its turn: its claim ends at once, what it does after that is refused, nobody asks it again, and another worker the owner names does the task",
        "On the real server: the claim ends with the act, each later call is refused, and the other worker finishes.",
      ),
      proof(
        `${T}scenarios-authority.test.ts`,
        "Scenario 26: the named reviewer's access is revoked between taking a review and its verdict: the verdict is refused, the review ends, nothing completes, and the reviewer the owner names next decides",
        "The same for a review that was taken.",
      ),
      proof(
        "test/team-wakes.test.ts",
        "a wake-up isn't handed over once what allowed it is withdrawn during the delivery's wait: the run stopped, Team switched off, the leader removed, access revoked, messaging switched off",
        "Each permission is looked at again as the last thing before a send.",
      ),
      proof(
        "test/team-workers.test.ts",
        "revoking the delegation cancels an outstanding designated offer without any permission upgrade",
        "A delegation that is revoked takes its open offer with it.",
      ),
    ],
  },
  {
    n: 27,
    title: "A run reaches its authorized limit",
    initial: "A run with work left has used all its turns.",
    expected: "Nothing more is sent, the reason is shown, and only the owner can raise the limit.",
    recovery: "The owner raises the limit, or stops the run.",
    final: "With a raised limit the run completes. Without one it waits and spends nothing.",
    tests: [
      proof(`${T}wakes.test.ts`, AT_TURN_LIMIT, "Wake-ups and messages stop at the limit, the run stays open, and it completes after the owner's raise."),
      proof(
        "test/team-wakes.test.ts",
        "at the turn limit a wake-up waits with `turn-limit` and spends nothing; it goes when the owner raises the limit",
        "The waiting wake-up names the limit as its reason.",
      ),
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: the leader's tool reads and changes nothing: no raise for anybody, and the owner's own change of the limit is what it reads next",
        "No agent can raise it.",
      ),
    ],
  },
  {
    n: 28,
    title: "A database migration is interrupted",
    initial: "A newer engine starts on an older ledger, and an upgrade step fails, or the process is killed inside it.",
    expected: "The ledger is whole at the last finished step, with nothing lost, and the next start goes on from there.",
    recovery: "The next start of the engine.",
    final: "The ledger has the newest version, and the run completes.",
    tests: [
      proof(
        `${T}scenarios-ledger.test.ts`,
        "Scenario 28: a ledger upgrade that fails at any point inside a step leaves the ledger at the step before, and the next start completes it with nothing lost",
        "A failure at each kind of statement of every step from 55 on, with the rows compared before and after.",
      ),
      proof(
        `${T}scenarios-ledger.test.ts`,
        "Scenario 28: a process killed inside a step of the ledger's upgrade leaves it at the step before, and the next start completes it with nothing lost",
        "The same with a real process that is killed.",
      ),
      proof(
        `${T}scenarios-ledger.test.ts`,
        "Scenario 28: the engine is killed in the middle of an upgrade during a run, and the next one upgrades the ledger and finishes the run",
        "A run under way before the upgrade completes after it.",
      ),
    ],
    limits: ["Steps up to 54 aren't interrupted by these tests. Every one shares its transaction with its version, as the later ones do."],
  },
  {
    n: 29,
    title: "A deployment's rollback restores an earlier state",
    initial: "A run with a held review and an adopted task, on both sides of the checkpoint the ledger goes back to.",
    expected: "Nothing is allowed that wasn't allowed then. Turns that were used stay used, the hold stands, and nothing is started before the owner goes on.",
    recovery: "The owner resumes the runs and decides what the page names.",
    final: "Each task is completed once, and the run completes.",
    tests: [
      proof(
        `${T}scenarios-rollback.test.ts`,
        "Scenario 29: a rollback to a checkpoint from before a review hold and an adoption: nothing is allowed that wasn't then, the hold stands, and the owner gets the run to its end",
        "The policy is over, the adoption is on record and the task outside the run, and the owner finishes it with four acts.",
      ),
      proof(
        `${T}scenarios-rollback.test.ts`,
        "Scenario 29: a rollback to a checkpoint from after a review hold and an adoption: nothing is allowed that wasn't then, the hold stands, and the owner gets the run to its end",
        "The same with both in the checkpoint: the adopted task stays in the run.",
      ),
      proof(
        `${T}reassignment-restore.test.ts`,
        "Reassignment, restored to before a handoff: the first claim stays over, the receipt stays, and the task waits for the owner",
        "A handoff made since isn't undone into two holders.",
      ),
      proof(
        "test/coordinator-rollback.test.ts",
        "what the coordinator spent, did and was allowed stays on record after a restoration, and allows nothing any more",
        "The same for the coordinator's own acts.",
      ),
      proof(
        "test/deployment-records.test.ts",
        "what a run did without asking still counts after a restoration, and it does nothing more until the owner allows it again",
        "Acts under a policy stay counted, and every policy is over.",
      ),
    ],
  },
  {
    n: 30,
    title: "A noncritical dashboard request fails or hangs",
    initial: "The Team page is open, and one of its secondary requests fails or never answers.",
    expected: "The rest of the page stays current and usable, and the failed part says so.",
    recovery: "The page asks again.",
    final: "The page is whole once the request answers.",
    tests: [
      proof(
        "test/dashboard-reads.test.ts",
        "a read beside the sessions that fails keeps neither the sessions nor the approvals back, and isn't a lost engine",
        "One secondary read fails. The sessions and approvals are shown as new, and the engine isn't said to be gone.",
      ),
      proof(
        "test/dashboard-reads.test.ts",
        "a read beside the sessions that never ends keeps neither the sessions nor the approvals back, and the next change reads it again",
        "One that never answers is ended by the page, and is read again.",
      ),
      proof(
        "test/dashboard-reads.test.ts",
        "once the tasks were read a failed read leaves them there, marked as not updated, and reads them again by itself",
        "What was read before stays and says that it isn't current, until the page's own next try answers.",
      ),
      proof(
        "test/dashboard-reads.test.ts",
        "a part the Team page can do without that hangs is left out in time, and the page is updated while the app's own figures hang as well",
        "The Team page is updated without the part that hangs, and says which part that is.",
      ),
    ],
    limits: ["These tests run the page's own reading code, with a clock and answers of the test. No browser shows the page in them."],
  },
  {
    n: 31,
    title: "Temporary disk capacity is insufficient",
    initial: "A run is under way, and the disk has too little space left.",
    expected: "Nothing new is started, the reason is shown, nothing on record is damaged, and work goes on once there is space.",
    recovery: "Space becomes available.",
    final: "The run completes. A task whose turn couldn't be measured meanwhile needs the owner's confirmation.",
    tests: [
      proof(
        "test/team-provider-stops.test.ts",
        LOW_DISK,
        "With little space left no turn is started, the wake-up says why, and the task is done once there is space.",
      ),
      ...[20, 35, 50, 65].map((commit) =>
        proof(
          `${T}scenarios-disk.test.ts`,
          `Scenario 31: the disk is full for a quarter of an hour from the run's commit ${commit} on: nothing is sent, what is on record stays whole, and the run goes on by itself once there is space`,
          "Every write is refused meanwhile. Nothing leaves, no message is sent or paid for twice, each task is completed once, and the ledger passes SQLite's own check.",
        ),
      ),
      proof(
        `${T}scenarios-disk.test.ts`,
        "Scenario 31: the disk is full between the record of a wake-up and its handoff: it never leaves, it counts as uncertain and is named to the owner, and the run goes on once the owner dismisses it",
        "The one moment that leaves the owner something: a wake-up that was recorded and couldn't be handed over.",
      ),
      proof(
        "test/app-engine.test.ts",
        "an engine whose ledger is out of reach for a while runs on, says once what fails, and works again after it",
        "A real engine's process: none of its timers ends it, and each works again once the ledger does.",
      ),
      proof(
        "test/app-engine.test.ts",
        "an engine that ended by itself is started again on the same data, and a clean end stays one",
        "Where the process ends all the same, the app starts it again.",
      ),
    ],
    limits: ["The full disk is the ledger's: its commits are refused as SQLite refuses them. What the engine writes to other files isn't tested."],
  },
  {
    n: 32,
    title: "An agent works repeatedly without measurable progress",
    initial: "An agent has turn after turn, and its task doesn't advance.",
    expected: "The number of such turns is bounded. Then the leader, and after it the owner, is told, and nothing loops.",
    recovery: "The leader's or the owner's decision.",
    final: "The task goes on another way, or waits for the owner with its reason.",
    tests: [
      readsOnly("worker"),
      readsOnly("leader"),
      readsOnly("named reviewer"),
      proof(`${T}review-rounds.test.ts`, TWO_ROUNDS, "Review rounds without progress are counted, and hold the task for its leader."),
      blockedForGood("its leader answers every time, and it always names another reason", "Three turns at most, then it is the owner's."),
      proof(
        "test/team-reports-only-engine.test.ts",
        "a worker that only reports is asked a fixed number of times, then its task is listed as stalled and the leader is told once, also over a restart",
        "Reports with nothing to show count as no progress, also where each says something else. After five the task is listed.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 32: a worker that only ever reports is asked a bounded number of times, and under the owner's policy its claim ends and a listed session does the task",
        "With the owner's terms for it the task goes on another way, the run completes, and what the first worker still reports is refused.",
      ),
      proof(
        "test/team-owes-engine.test.ts",
        "at its note cap a claim still takes what blocks it, its return to work and the end of a wait, a few of them, and its completion after those",
        "A claim with every note it may have can still be completed or blocked, a few times. After that the task is listed with that reason.",
      ),
    ],
  },
  {
    n: 33,
    title: "A task is impossible under the authority there is",
    initial: "A worker needs something that nobody in the run may give it.",
    expected: "It says so, the leader has its say, and after a few turns the owner has the task with the reason. Nobody is given more than the owner allowed.",
    recovery: "The owner's decision.",
    final: "The other work is done, and this task waits for the owner.",
    tests: [
      blockedForGood("and its leader never answers", "One turn of the worker, one wake-up of the leader, then it is the owner's."),
      blockedForGood("its leader answers, and it says the same again", "The same blocker again after the answer makes it the owner's."),
      impossible("says so, and its leader's answer changes nothing", "Two turns of the worker and one of the leader. The two tasks beside it are completed."),
      impossible("says so, and its leader has no answer", "One turn of each, and the tasks beside it are completed."),
      impossible("only says that it goes on", "A bounded number of reports, then it is listed, and the tasks beside it are completed."),
    ],
  },
  {
    n: 34,
    title: "A blocked resource becomes available again",
    initial: "Wake-ups wait for memory, billing, access, or a provider's limit.",
    expected: "Each waits with its own reason and goes by itself once the resource is there.",
    recovery: "The engine's next look.",
    final: "The run goes on without the owner.",
    tests: [
      proof("test/team-wakes.test.ts", OWN_REASONS, "Each hold names its reason, and ends with it."),
      proof("test/team-provider-stops.test.ts", LIMIT_OVER, "A provider's limit is one of them: the wake-up names it, and goes again by itself."),
      proof("test/team-provider-stops.test.ts", LOW_DISK, "So is the disk: the wake-up waits with that reason, and the task is done once there is space."),
    ],
  },
  {
    n: 35,
    title: "The objective is completed while unrelated work remains",
    initial: "A project with open tasks that belong to no run, and a run with a goal of its own.",
    expected: "The run ends when its own tasks are done. Nobody takes up the rest.",
    recovery: "None is needed.",
    final: "The run has ended as completed, and the other tasks are as the owner left them.",
    tests: [
      proof(
        `${T}scenarios-idle.test.ts`,
        "Scenario 35: a run ends as its own objective is reached, and nothing of the project's other open work is begun, claimed or sent for",
        "Two hours after the end there was no further turn or message, and no field of the other tasks changed.",
      ),
      proof(
        `${T}autonomy.test.ts`,
        "Team autonomy: a standby leads its own run and nothing else in the project",
        "Also under a leader that took over, the other task stays open.",
      ),
    ],
  },
  {
    n: 36,
    title: "Every agent is idle while there is work to act on",
    initial: "Agents end their turns with their work still to do, and nobody is at work.",
    expected: "The engine asks the right session again within minutes. What nobody does after that is the owner's, with a bounded number of turns.",
    recovery: "A wake-up for what is owed.",
    final: "The run completes, or stands still with everything listed.",
    tests: [
      proof(
        `${T}scenarios-idle.test.ts`,
        "Scenario 36: every agent ends its turn with its work still to do, each time: with nobody at work, the engine asks the right one again within minutes, and the run finishes without the owner",
        "Every other turn does nothing, nobody is idle for more than five minutes, and the run completes with two owner actions.",
      ),
      proof(
        "test/team-owed-engine.test.ts",
        "a worker that does nothing is woken twice for its offer, then the task is listed for the owner and the leader is told once",
        "What a session never does is listed.",
      ),
      proof(
        "test/team-owed-engine.test.ts",
        "with nobody doing anything the run stops by itself: each session is woken a fixed number of times, whatever time passes",
        "The turns spent on sessions that do nothing are bounded.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 36: a worker and a leader that do nothing with the owner away: each is asked twice, the other task is done, and the rest stands listed without another turn",
        "Under a policy the leader is told of the stalled task a second time. Then it is the owner's, and eight hours cost no further turn.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 36: a task that its worker turned down while it had other work is offered to it again once it holds nothing, without the owner",
        "A worker with its hands full says no, and gets the task again once it is done with the rest.",
      ),
      proof(
        `${T}scenarios-stopped.test.ts`,
        "Scenario 36: a worker that turns a task down every time is asked three times more, and then the task is the owner's",
        "The engine doesn't go on asking: after the third time eight hours cost no further turn.",
      ),
    ],
  },
];
