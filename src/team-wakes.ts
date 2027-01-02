// Team wake-ups (docs/adr/0007-team-coordination-loop.md, "Wake-ups"; docs/team.md).
//
// A wake-up is a short fixed message from Agent Connector itself that tells one session to call list_tasks. It never
// carries a task's text, the goal or any agent's words: the recipient reads its work through its own view.
//
// Causes. Each event a session should hear of is one cause: a reason, and the record it is about. The module that
// owns the event calls arise() in the transaction that made it possible, and arise() only writes rows. A cause is
// one row for one recipient, reason and record. A repeat of it is refused, except that what the recipient itself did
// renews it, once each: an attempt that was refused, or a turn that ended with the work unfinished (src/team-owed.ts
// decides that). One dropped because it no longer stood told nobody, and waits again if it comes to stand again. The
// leader's own causes name no session: they belong to whichever designation leads the run when the wake-up is sent,
// so a change of leader moves them in the statement that makes it (storage does that, migration 44).
//
// Sending. tick() gathers a recipient's waiting causes, asks the owning module whether each still stands (the
// `stands` registry: a reason with no predicate never sends), and drops the ones that don't. A recipient has one
// waiting wake-up. When it has work in more than one run, that wake-up is for a run it can be woken for now, so work it
// can't be woken for never holds up work it can; with none, it says why it waits, in a fixed order. It is cancelled
// only when no cause remains anywhere. It goes through the messenger as any message does: every guard but the
// requesting sender's, every limiter (the run's turn and the owner's pauses), the journal, and the integration's
// delivery, which the billing gate wraps. The decision, the turn and the journal entry are one transaction, and the
// wake-up becomes `sending` in it. Right before the handoff, after any wait for billing, the whole decision is made
// again, by the same function (decide()): if the answer isn't the same, nothing is sent, the turn comes back and it is
// recorded as refused, never as uncertain. It is never sent twice: an engine that stops after that transaction finds it `sending` at its next start and records
// `uncertain`. Nothing here opens or starts a session.
//
// Settling. While a wake-up is outstanding it follows its message in the journal, which may learn later that the
// message was refused, that nobody can tell, or that it arrived after all. The recipient's own list_tasks call answers
// it, also during the handoff. That call settles a cause only if its answer showed the cause's record (the `shows`
// registry: a reason with no predicate is not shown). A wake-up nobody answers in UNANSWERED_MS, or in the turn that
// took it, is `unanswered`. A definite refusal, whenever it is learned, means it never arrived, so its causes wait
// again, no sooner than a growing delay. An uncertain one stays outstanding, holding later ones, until the recipient
// reads its tasks or the owner dismisses it, and then what still stands of it waits again.
//
// The project's coordinator takes part in no run. What a run has for it (COORDINATOR_WAKE_REASONS, raised in
// src/team-coordinator-wakes.ts) is told on that run's turn, in that run's place, and only while the run's owner lets it
// pay for that (docs/team-autonomy.md, "Waking the coordinator"). Everything above holds for it. Its text names the tool
// it decides with, and what it is shown in a turn it has anyway settles there, whichever run it is of. An arbiter a run's
// leader asked to rule has no part in that run either, and is told in the same way (src/team-arbiter-wakes.ts). Where
// workstreams don't run independently it may also be told along with work of its own, in the ordinary text.
import { randomBytes } from "node:crypto";
import {
  type AgentWriteMode,
  COORDINATOR_WAKE_REASONS,
  type SessionReadiness,
  TEAM_DEFAULTS,
  type TeamMode,
  type TeamRun,
  type TeamWake,
  WAKE_HOLDS,
  WAKE_REASONS,
  type WakeCause,
  type WakeHold,
  type WakeReason,
  type WakeState,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import { writeTransaction } from "./transaction.ts";
import { openingWorkers } from "./team-worker-schema.ts";
import type { AgentAccess } from "./messaging/access.ts";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { type Delivery, type Integrations, toolAllowed } from "./messaging/integration.ts";
import type { MessageState } from "./messaging/journal.ts";
import type { ReadinessSubject } from "./messaging/readiness.ts";
import type { EngineSender, EngineSendResult } from "./messaging/messenger.ts";
import type { LedgerPlace, ToldCause } from "./team-work.ts";
import { sameFolder } from "./turn-changes.ts";
import { freeMemoryMb, TEAM_REFUSALS, type TeamRuns, type WakeLimits, type WakeReadings, wakeHold } from "./team-runs.ts";
import { lastTurn, type TurnEvidence } from "./turn-records.ts";
import { keepReset, providerStop, type ProviderStop, type UsageResets } from "./team-provider-stops.ts";
import { COORDINATE_TOOL, checkoutHeld, executionMode, participantRuns, participationEpoch, settleStarted, TEAM_RUN_TOOL } from "./team-execution.ts";
import { ClaimError } from "./working-errors.ts";

/** The whole text of a wake-up. `{id}` is the wake-up's own id; nothing else is ever put in. */
export const WAKE_TEXT = "Agent Connector team wake-up {id}: there is work waiting for this session. Call list_tasks.";
/**
 * The same for the project's coordinator, as fixed. It names the one tool whose answer is what the coordinator decides
 * by, so a session that holds no task isn't sent through the project's whole task list first.
 */
export const COORDINATOR_WAKE_TEXT = `Agent Connector team wake-up {id}: a decision waits for this session as the project's coordinator. Call ${COORDINATE_TOOL}.`;
export const wakeText = (id: string, coordinator = false) => (coordinator ? COORDINATOR_WAKE_TEXT : WAKE_TEXT).replace("{id}", id);
/** And for an arbiter a run's leader asked: it names the one call that reads the request it is to rule on. */
export const ARBITER_WAKE_TEXT = `Agent Connector team wake-up {id}: a request to rule waits for this session as an arbiter. Call ${TEAM_RUN_TOOL} with action arbitrations.`;
/** What a wake-up is for, where it isn't its run's own work: a decision of the project's coordinator, or a ruling of an arbiter. */
type WokenTo = "decide" | "rule" | null;
const textFor = (id: string, to: WokenTo) => (to === "rule" ? ARBITER_WAKE_TEXT.replace("{id}", id) : wakeText(id, to === "decide"));

/** A sent wake-up the recipient hasn't answered by reading its tasks is `unanswered` after this long. */
export const UNANSWERED_MS = 30 * 60_000;
/** Another session's turn in the recipient's folder holds a wake-up no longer than this, from when nothing else did. */
export const FOLDER_BUSY_MS = 30 * 60_000;
/** An open turn of which nothing is seen or heard for this long isn't work any more (TeamWakes.openTurns). */
export const SIGN_OF_LIFE_MS = 30 * 60_000;
/**
 * A message its session's client still has in its queue starts a turn as soon as the client is idle. So a client found
 * idle this long after the last sign of life has nothing left to start.
 */
export const QUEUE_EMPTY_MS = 10_000;
/** Two clocks that are further apart than this since the last look weren't both left alone. */
const CLOCK_SLACK_MS = 100;
/** After a definite refusal, the same causes aren't tried again before this, doubling each time up to the limit. */
export const REFUSED_RETRY_MS = 60_000;
export const REFUSED_RETRY_MAX_MS = 30 * 60_000;

/** The leader's own reasons: they follow the run, not a session. */
export const LEADER_REASONS: readonly WakeReason[] = [
  "plan-requested",
  "task-blocked",
  "task-stalled",
  "task-done",
  "plan-decided",
  "coordination-answered",
  "arbitration-answered",
];
/** Those of them that leave something for the leader to do, so a turn of its own that left it raises it again (src/team-owed.ts). The others are news. */
const LEADERS_TO_DO: readonly WakeReason[] = ["plan-requested", "task-blocked", "task-stalled"];
/** What an arbiter is woken for (src/team-arbiter-wakes.ts). */
const ASKED_TO_RULE: WakeReason = "arbitration-asked";
/**
 * What a session is woken for that needs no part in the run the cause is about: the project's coordinator
 * (src/team-coordinator-wakes.ts) and an arbiter. That run pays, and only in its own place among the others (`queues`).
 */
const OUTSIDE: readonly WakeReason[] = [...COORDINATOR_WAKE_REASONS, ASKED_TO_RULE];
/** The same as an SQL list. */
const OUTSIDERS = OUTSIDE.map((r) => `'${r}'`).join(", ");
/** The ones gathered for a while (`leaderDigestMs`) before the leader, the project's coordinator or an arbiter is woken. */
const GROUPED: readonly WakeReason[] = [
  "task-blocked",
  "task-stalled",
  "task-done",
  "plan-decided",
  "coordination-answered",
  "arbitration-answered",
  ...OUTSIDE,
];
const TOOL = "list_tasks";
/** The tool a wake-up names, which its recipient has to have. */
const toolOf = (to: WokenTo) => (to === "decide" ? COORDINATE_TOOL : to === "rule" ? TEAM_RUN_TOOL : TOOL);
/**
 * What a wake-up is for, from all it goes for. One with anything of its run's own work in it says list_tasks. No
 * session is asked both of the others: a coordinator can't be asked to rule (src/team-review-rounds.ts).
 */
const wokenTo = (causes: readonly { reason: string }[]): WokenTo => {
  const all = (reasons: readonly string[]) => causes.length > 0 && causes.every((c) => reasons.includes(c.reason));
  return all(COORDINATOR_WAKE_REASONS) ? "decide" : all([ASKED_TO_RULE]) ? "rule" : null;
};
const NO_TURN = "team-wakes:no-turn";

/**
 * What a session's reported readiness says of the one tool a wake-up asks it to call, with one of the engine's own
 * sentences. `missing` only for a known no: its relay started and never connected, it hasn't listed the tools, or its
 * current list doesn't have this one. `met` for a current list that has it. `unknown` for everything else: nothing
 * reported for the session, or a list that went stale. A wake-up is held only by the known no (`lacks`). The
 * readiness check for leaving a run unattended reads the same answer and says the unknown as not determined
 * (src/team-overnight.ts). `tool` is the one the wake-up names: a project's coordinator and an arbiter are asked for others.
 */
export function readsTasks(now: SessionReadiness | undefined, tool: string = TOOL): { state: "met" | "missing" | "unknown"; says: string } {
  if (!now) return { state: "unknown", says: "Nothing is reported of its client." };
  if (now.connected.state === false) return { state: "missing", says: "Its client started Agent Connector's tools and never connected to them." };
  if (now.advertised.state === false) return { state: "missing", says: "Its client is connected and hasn't listed Agent Connector's tools." };
  if (now.advertised.state !== true) return { state: "unknown", says: now.advertised.reason ?? "Its client hasn't reported the tool list as it is now." };
  return now.advertised.tools?.includes(tool) ? { state: "met", says: "" } : { state: "missing", says: `The tool list its client reported has no ${tool}.` };
}

/**
 * Whether a cause still stands for this recipient now: for one that asks for something, whether the tool it asks for
 * would let the session do it at this moment (teamStands, src/team-work.ts). Null: not at this moment, or it can't be
 * told, and it isn't over. That cause keeps waiting and is asked about again; only `false` ends it.
 */
export type Stands = (cause: WakeCause, recipient: string, run: TeamRun) => boolean | null;
/**
 * Whether this very list_tasks answer showed its caller what the cause is about: the offer itself, the proposal
 * itself, the run that needs a plan. `answer` is the tool's whole answer, for the run's own project.
 */
export type Shows = (cause: WakeCause, recipient: string, run: TeamRun, answer: Readonly<Record<string, unknown>>) => boolean;

/**
 * What arise() did. `repeat`: this recipient, reason and record already has its cause, and nothing but what the
 * recipient itself did renews one. `not-ruled`: the task it is about isn't one the Team rules hold for now, as when it
 * was moved to another project. `standing`: it is already waiting or out. `attempt-used`: that act already renewed
 * it once.
 */
export type Arisen = { arisen: true; renewed: boolean } | { arisen: false; why: "run-ended" | "not-ruled" | "repeat" | "standing" | "attempt-used" };

export interface TeamWakesDeps {
  checkout?: import("./team-execution.ts").CheckoutReader;
  runs: TeamRuns;
  integrations: Integrations;
  access: AgentAccess;
  /**
   * The one project a folder is in now (Projects.onlyProject): null for none, undefined when that can't be told, also
   * because another project may have a say. Then a wake-up waits, and is decided again: that is no word on the session.
   */
  projectNow: (folder: string | null) => string | null | undefined;
  /** Where a folder's path leads (Projects.leadsTo): the same for each name one folder has, as a run counts it. */
  leadsTo: (folder: string) => string;
  /** The messenger's sender for this module (Messenger.engineSender), taken once when the engine is composed. */
  send: EngineSender;
  /** The project's settings as they stand now (src/working-claims.ts): nothing goes where Team or agents are off. */
  settings: (project: string) => { mode: AgentWriteMode; team: TeamMode };
  /** Sessions at work now. Without it, or with null, by the turn records and what clients say of them (openTurns). */
  workingSessions?: () => number | null;
  /** Free memory now, in megabytes. Default: the operating system's own reading (src/team-runs.ts). */
  freeMemoryMb?: () => number;
  /** The least that is free on a drive a turn needs, in this project where one is named, in megabytes (src/team-runs.ts). Without it nothing waits for that. */
  freeDiskMb?: (project: string | null) => number | undefined;
  /** Whether the look at the session's folder before this delivery took too long, and it is better tried again (TeamBaselines.unseen). Asked last of all. */
  unseen?: (session: string) => boolean;
  /** A wake-up of the session begins: what `unseen` still says of an earlier message to it is over. */
  looksAnew?: (session: string) => void;
  /** When an agent's account may be used again, where its provider says so. Only a hint for when to ask (src/team-provider-stops.ts). */
  resets?: UsageResets;
  /**
   * What is known now about sessions' tools (readinessOf, src/messaging/readiness.ts). A session known not to have
   * list_tasks isn't woken. Without this, or where it says "unknown", the wake-up goes.
   */
  readiness?: (sessions: ReadinessSubject[]) => Promise<Map<string, SessionReadiness>>;
  /** The owner's limits (src/config.ts). Without them, TEAM_DEFAULTS. */
  limits?: () => WakeLimits & { leaderDigestMs: number };
  unansweredMs?: number;
  clock?: () => number;
  /** A clock nobody sets, in milliseconds. Default: performance.now, or `clock` where that is given. */
  ticks?: () => number;
  onChange?: () => void;
}

interface CauseRow {
  seq: number;
  run: string;
  recipient: string | null;
  reason: WakeReason;
  subject: string;
  task: string | null;
  state: "waiting" | "sent" | "seen" | "dropped";
  why: "gone" | "run-ended" | null;
  wake: string | null;
  leader: string | null;
  armed: number;
  raised: number;
  at: number;
  settled_at: number | null;
  not_before: number | null;
  upto: string | null;
}
interface WakeRow {
  id: string;
  run: string;
  recipient: string;
  recipient_epoch: number | null;
  state: WakeState;
  hold: WakeHold | null;
  message: string | null;
  causes: string | null;
  created_at: number;
  sending_at: number | null;
  sent_at: number | null;
  handed_at: number | null;
  upto: string | null;
  settled_at: number | null;
  dismissed_at: number | null;
  folder_since: number | null;
}

/** What only a session's client can say, as it was read at one moment. */
interface ClientReading {
  /** It is in a turn, by its client's own word. What its client can't tell doesn't count as one. */
  busy: boolean;
  /** The session as its client lists it. Null: it doesn't, or it can't be asked. */
  session: { workspace: string | null } | null;
  /** Whether its client is known not to have this tool: the one its wake-up names is known once what it goes for is. */
  lacks: (tool: string) => boolean;
}

/** A session that may be at work in a turn that no record tells of (TeamWakes.unrecorded). */
interface Unrecorded {
  session: string;
  /** The session with what shows it: the wake-up, its read and when its message was taken. Its client's word is about this. */
  about: string;
  /** The last thing that shows it: its client is asked about a turn that was there then. */
  shown: number;
  /** Its client was asked since, and it is in no turn. */
  over: boolean;
}
/** What a session's client said of a turn no record tells of. */
interface Word {
  /** When its client was first asked about this, or last had it in a turn, by the clock nobody sets. */
  since: number;
  /** When it last had it in a turn. */
  busy: number | null;
  /** It was in no turn, or its process was gone, when it was asked last. */
  out: "idle" | "gone" | null;
  /** That was long enough after the last sign of life for its queue to be empty (QUEUE_EMPTY_MS). */
  settled: boolean;
}

/** An open turn record, as TeamWakes.openTurns takes it. */
interface OpenTurn {
  id: number;
  session: string;
  folder: string | null;
  began: number;
  /** When its client was found idle in it. */
  idle: number | null;
  /** Since when its session is no longer at work in it. Null while it is. */
  over: number | null;
}

/** Everything one decision goes by that isn't read in it. */
interface Asked {
  id: string;
  recipient: string;
  run: TeamRun | null;
  /** The causes as they are now: the ones that wait, or at the last look the ones it goes for. */
  causes: CauseRow[];
  /** Null: its client hasn't been asked yet. */
  client: ClientReading | null;
  /** The folder the session is in at the last look: undefined when it can't be told. Before that, the folder its client gave. */
  folderNow?: () => string | null | undefined;
  now: number;
}
/**
 * Send it now, with exactly these causes; or hold it, for this reason. `gone`: nothing is left that it could be for.
 * `ask`: nothing holds it so far, and what comes next is its client's to say.
 */
type Decision = { send: CauseRow[] } | { hold: WakeHold } | "gone" | "ask";

/** A wake-up this read answers: none of the causes it went for arose after the read began. */
const SINCE = "NOT EXISTS (SELECT 1 FROM team_wake_causes c WHERE c.wake = team_wakes.id AND c.state = 'sent' AND c.armed > ?)";
const OUTSTANDING = "(state IN ('sending', 'sent') OR (state = 'uncertain' AND dismissed_at IS NULL))";
const SET_UNANSWERED = "UPDATE team_wakes SET state = 'unanswered', settled_at = ? WHERE id = ? AND state = 'sent'";
/** The journal's words for a message its recipient's client has. */
const ARRIVED: readonly (MessageState | null)[] = ["queued", "observed"];
/** The holds that go by the session's client: what comes before them is read from the ledger alone. */
const CLIENTS: readonly WakeHold[] = ["busy", "closed", "not-ready"];
/**
 * Why a wake-up that was allowed is stopped at the last look, for the journal. The readiness check for leaving a run
 * unattended says a wake-up that waits in the same words (src/team-overnight.ts).
 */
export const STOPPED: Record<WakeHold, string> = {
  grouping: "what is left of it is still being gathered",
  outstanding: "an earlier one to the session isn't settled",
  paused: "the run is paused",
  "turn-limit": "the run has used its turns",
  busy: "the session began a turn",
  closed: "the session can't be reached without opening it",
  "not-ready": "the session's client doesn't have list_tasks",
  "usage-limit": "the session's last turn ended at a usage limit",
  "provider-error": "the session's last turn ended at an error of its provider",
  "sessions-working": "as many sessions are working as may",
  "low-memory": "little memory is free",
  "low-disk": "little disk space is free",
  billing: "its provider has nothing left that may be used",
  "not-permitted": "what it needs can't be done, isn't allowed or can't be read at this moment",
  "folder-busy": "another session began its turn in the same folder",
};
const stopped = (why: string) => `The team wake-up wasn't handed over: ${why}. It is tried again.`;
const UNSEEN = stopped("its folder couldn't be looked at in time, and what the session changes there couldn't be told for certain");
const CHANGED = stopped("a part of what it was for no longer stands, or can't be done at this moment");
const WITHDRAWN = "The team wake-up was withdrawn before it was handed over: what it was for no longer stands.";
const isReason = (v: unknown): v is WakeReason => (WAKE_REASONS as readonly unknown[]).includes(v);
const causeOf = (r: CauseRow): WakeCause => ({ reason: r.reason, subject: r.subject, task: r.task, at: Number(r.at) });
/** A place in the ledger as it was stored. Without one everything came after. */
const placeOf = (stored: string | null | undefined): LedgerPlace => ({ event: 0, plan: 0, turn: 0, ...(stored && JSON.parse(stored)) });
/**
 * The name of a session's own turn, as what it did that raises a cause: `turn` is the turn record's id. `again`: that
 * turn raised it before, when it counted as over, and went on after the session was told. This is when it was over then.
 */
export const turnAct = (session: string, turn: number | "", again?: number) => `turn:${session}:${turn}${again === undefined ? "" : `+${again}`}`;
const text = (v: unknown, max: number) => typeof v === "string" && v.length >= 1 && v.length <= max;

/** "<agent>:<session id>", split at the first colon. */
function endpointOf(recipient: string): { agent: string; sessionId: string } | null {
  const i = recipient.indexOf(":");
  return i > 0 && i < recipient.length - 1 ? { agent: recipient.slice(0, i), sessionId: recipient.slice(i + 1) } : null;
}

export class TeamWakes {
  private readonly db: Db;
  private readonly deps: TeamWakesDeps;
  private readonly clock: () => number;
  private readonly ticks: () => number;
  private readonly predicates = new Map<WakeReason, Stands>();
  private readonly showing = new Map<WakeReason, Shows>();
  /**
   * Wake-ups this process is handing over now: their result is on its way. `read` is the recipient's latest read
   * since the last look, so since nothing but the handoff itself was left. It is only kept here, until the result is
   * recorded: an engine that stops can't tell the next one whether the message had left before the read.
   */
  private readonly inFlight = new Map<string, { read: number | null }>();
  /** When each session's client last said that it is in its open turn, or that it is there (heard). Null: not yet. */
  private readonly said = new Map<string, { turnAt: number; busy: number | null; running: number | null }>();
  /** What a session's client said when it was asked about a turn no record tells of (ask), by what shows that turn. */
  private readonly word = new Map<string, Word>();
  /** The last wake-up to each session, and its last read, whose turn was found over: that stays so, whatever the clock says. */
  private readonly finished = new Map<string, { wake: string | null; read: string }>();
  /** The message of a session's last wake-up whose turn its client said was over (chargedFolders). */
  private readonly hadTurn = new Map<string, number>();
  /** When a turn in the folder first was all that held a wake-up, by the clock nobody sets (folderHolds). */
  private readonly heldFrom = new Map<string, number>();
  /** The folder each recipient's client listed it in when it was last decided for: what names the session that holds it. */
  private readonly listed = new Map<string, string | null>();
  /** The two clocks at the last pass (turned). */
  private clockAt: { at: number; ticks: number } | null = null;
  /** Where the clock stood when it was last found set back, and up to where a time may be from before that. */
  private turnedBack: number | null = null;
  private untold = 0;
  /** Sessions whose client is being asked now. A client that doesn't answer keeps no later pass waiting. */
  private readonly asking = new Set<string>();
  /** When this engine run began to listen: until a client was asked about a turn, that is when it was last heard of. */
  private readonly began: number;
  /** Recipients a pass is deciding for now: a slow handoff to one session never holds up another's wake-up. */
  private readonly deciding = new Set<string>();

  /**
   * The owning modules' predicates, one per reason, each registered once when the engine is composed. Before a send,
   * every cause is asked by itself. A reason nobody registered never sends: its causes wait.
   */
  readonly stands = {
    register: (reason: WakeReason, predicate: Stands): void => {
      if (!isReason(reason)) throw new TypeError("Not a wake-up reason.");
      if (this.predicates.has(reason)) throw new Error(`Whether "${reason}" stands is already decided by another module.`);
      this.predicates.set(reason, predicate);
    },
    has: (reason: WakeReason): boolean => this.predicates.has(reason),
  };

  /**
   * The same modules' word on whether a list_tasks answer showed a cause's record, one per reason. Only then does
   * that read settle the cause. A reason nobody registered is never shown: its cause still gets its wake-up.
   */
  readonly shows = {
    register: (reason: WakeReason, predicate: Shows): void => {
      if (!isReason(reason)) throw new TypeError("Not a wake-up reason.");
      if (this.showing.has(reason)) throw new Error(`Whether an answer shows "${reason}" is already decided by another module.`);
      this.showing.set(reason, predicate);
    },
    has: (reason: WakeReason): boolean => this.showing.has(reason),
  };

  constructor(db: Db, deps: TeamWakesDeps) {
    this.db = db;
    this.deps = deps;
    this.clock = deps.clock ?? Date.now;
    this.ticks = deps.ticks ?? deps.clock ?? (() => performance.now());
    this.began = this.clock();
  }

  /** Joins the caller's open transaction, or runs its own. */
  private tx<T>(fn: () => T): T {
    return this.db.isTransaction ? fn() : writeTransaction(this.db, fn);
  }

  private nextArmed(): number {
    return this.mark() + 1;
  }

  /** The place of the latest arising: a read settles only what arose up to the mark taken before it. */
  mark(): number {
    return Number((this.db.prepare("SELECT coalesce(MAX(armed), 0) AS n FROM team_wake_causes").get() as { n: number }).n);
  }

  /**
   * An event `recipient` should hear of, in `run`. Call it in the transaction that made the event possible: it joins
   * that transaction and only writes rows. `recipient` is "<agent>:<session id>" for the worker's and the reviewer's
   * reasons, and null for the leader's own, which go to whoever leads the run when the wake-up is sent.
   *
   * `cause.subject` is the record the event is about (this offer, this proposal, this plan, this claim's block). One
   * recipient, reason and subject is one cause for good: a repeat is refused, whatever any other session did. Only
   * `attempt` renews one the recipient was told of: the id of something the recipient itself did, each once. That is
   * its own refused attempt to take the work (it tried to accept the offer and had no room), passed when room returns
   * with the offer still pending; or its turn that ended with this unfinished (turnAct), also for the plan its leader
   * is asked for. A cause dropped because it no longer stood told nobody: it waits again if it arises again.
   *
   * `notBefore`: a wake-up with nothing else in it isn't sent before this time. One that goes for something else
   * takes it along. A repeat leaves that time as it is, unless it says `sooner`: then a cause nobody was told of yet
   * takes the earlier of the two. Whatever else gave a cause its time keeps it.
   */
  arise(
    cause: { reason: WakeReason; subject: string; task?: string | null },
    recipient: string | null,
    run: string,
    opts: { attempt?: string; now?: number; notBefore?: number; sooner?: boolean } = {},
  ): Arisen {
    if (!isReason(cause?.reason)) throw new TypeError("Not a wake-up reason.");
    if (!text(cause.subject, 200)) throw new TypeError("A cause names the record it is about.");
    const task = cause.task ?? null;
    if (task !== null && !text(task, 200)) throw new TypeError("A cause's task is its id.");
    const leaders = LEADER_REASONS.includes(cause.reason);
    if (leaders ? recipient !== null : typeof recipient !== "string" || !endpointOf(recipient))
      throw new TypeError(leaders ? "A leader's cause names no session: it follows the run." : "A cause names its recipient as <agent>:<session id>.");
    if (opts.attempt !== undefined && ((leaders && !LEADERS_TO_DO.includes(cause.reason)) || OUTSIDE.includes(cause.reason) || !text(opts.attempt, 200)))
      throw new TypeError("An attempt is the recipient's own, by its id.");
    const now = opts.now ?? this.clock();
    const later = opts.notBefore ?? null;
    return this.tx((): Arisen => {
      const live = this.db.prepare("SELECT 1 FROM team_runs WHERE id = ? AND state <> 'ended'").get(run);
      if (!live) return { arisen: false, why: "run-ended" };
      if (task !== null && !this.db.prepare("SELECT 1 FROM team_ruled_tasks WHERE task = ? AND run = ?").get(task, run))
        return { arisen: false, why: "not-ruled" };
      const row = this.db
        .prepare("SELECT * FROM team_wake_causes WHERE run = ? AND coalesce(recipient, '') = ? AND reason = ? AND subject = ?")
        .get(run, recipient ?? "", cause.reason, cause.subject) as CauseRow | undefined;
      const attempted = this.db.prepare("INSERT INTO team_wake_attempts(cause, attempt, raised, at, upto) VALUES (?, ?, ?, ?, ?)");
      const upto = opts.attempt === undefined ? "" : JSON.stringify(this.ledgerPlace(run, recipient));
      if (!row) {
        const { lastInsertRowid } = this.db
          .prepare(
            "INSERT INTO team_wake_causes(run, recipient, reason, subject, task, state, armed, first_at, at, not_before) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)",
          )
          .run(run, recipient, cause.reason, cause.subject, task, this.nextArmed(), now, now, later);
        if (opts.attempt !== undefined) attempted.run(lastInsertRowid, opts.attempt, 1, now, upto);
        return { arisen: true, renewed: false };
      }
      if (row.state === "dropped" && row.why === "gone" && opts.attempt === undefined) {
        this.db
          .prepare(
            "UPDATE team_wake_causes SET state = 'waiting', why = NULL, wake = NULL, leader = NULL, settled_at = NULL, armed = ?, at = ?, not_before = ? WHERE seq = ?",
          )
          .run(this.nextArmed(), now, later, row.seq);
        return { arisen: true, renewed: true };
      }
      if (opts.attempt === undefined) {
        // The same event, which its caller says can be told sooner than was known when it arose (a wait whose result came
        // before its time): only ever sooner, and only while it waits with the time it arose with. One that a turn of
        // the recipient's own raised again has that turn's time, which nothing shortens. It is the one cause all the same.
        const sooner = opts.sooner && row.state === "waiting" && later !== null && row.not_before !== null && later < Number(row.not_before);
        if (sooner && !this.db.prepare("SELECT 1 FROM team_wake_attempts WHERE cause = ?").get(row.seq))
          this.db.prepare("UPDATE team_wake_causes SET not_before = ? WHERE seq = ?").run(later, row.seq);
        return { arisen: false, why: "repeat" };
      }
      if (row.state === "waiting") return { arisen: false, why: "standing" };
      if (row.state === "sent" && row.wake && this.db.prepare(`SELECT 1 FROM team_wakes WHERE id = ? AND ${OUTSTANDING}`).get(row.wake))
        return { arisen: false, why: "standing" };
      if (this.db.prepare("SELECT 1 FROM team_wake_attempts WHERE cause = ? AND attempt = ?").get(row.seq, opts.attempt))
        return { arisen: false, why: "attempt-used" };
      const raised = Number(row.raised) + 1;
      attempted.run(row.seq, opts.attempt, raised, now, upto);
      this.db
        .prepare(
          "UPDATE team_wake_causes SET state = 'waiting', why = NULL, wake = NULL, leader = NULL, settled_at = NULL, attempt = ?, raised = ?, armed = ?, at = ?, not_before = ? WHERE seq = ?",
        )
        .run(opts.attempt, raised, this.nextArmed(), now, later, row.seq);
      return { arisen: true, renewed: true };
    });
  }

  /** How far the ledger has got now, for a run and a session. */
  private ledgerPlace(run: string, session: string | null): LedgerPlace {
    const row = this.db
      .prepare(
        `SELECT (SELECT coalesce(max(seq), 0) FROM work_events) AS event, (SELECT coalesce(max(revision), 0) FROM team_plans WHERE run = ?) AS plan,
                (SELECT coalesce(max(id), 0) FROM turn_records WHERE session = ? AND ended IS NOT NULL AND late = 0) AS turn`,
      )
      .get(run, session) as unknown as LedgerPlace;
    return { event: Number(row.event), plan: Number(row.plan), turn: Number(row.turn) };
  }

  /**
   * What `session` was last told of one record in a run, for the module that decides whether to tell it once more
   * (src/team-owed.ts), or null when nothing about it ever arose. `record` is the subject, or its part before ":"
   * where the subject names the event as well; null for the plan a leader is asked for, whatever asked last. Joins the
   * caller's transaction.
   */
  told(about: { reason: WakeReason; record: string | null }, session: string, run: string): ToldCause | null {
    const row = this.db
      .prepare(
        `SELECT * FROM team_wake_causes WHERE run = ? AND reason = ? AND coalesce(recipient, ?) = ?
           AND (? IS NULL OR subject = ? OR substr(subject, 1, length(?) + 1) = ? || ':') ORDER BY armed DESC, seq DESC LIMIT 1`,
      )
      .get(run, about.reason, session, session, about.record, about.record, about.record, about.record) as CauseRow | undefined;
    if (!row) return null;
    const act = turnAct(session, "");
    const turns = (
      this.db.prepare("SELECT attempt FROM team_wake_attempts WHERE cause = ? AND substr(attempt, 1, length(?)) = ?").all(row.seq, act, act) as Array<{
        attempt: string;
      }>
    ).map((a) => Number.parseInt(a.attempt.slice(act.length), 10));
    const stopped = this.db.prepare("SELECT 1 FROM turn_records WHERE id = ? AND session = ? AND ended IN ('usage-limit', 'error')");
    const raised = this.db.prepare("SELECT upto FROM team_wake_attempts WHERE cause = ? ORDER BY raised DESC LIMIT 1").get(row.seq) as
      | { upto: string }
      | undefined;
    const out = row.state === "sent" && row.wake !== null && !!this.db.prepare(`SELECT 1 FROM team_wakes WHERE id = ? AND ${OUTSTANDING}`).get(row.wake);
    // By a wake-up it was told when that left, not when its turn was reserved: a turn in between knew nothing of it.
    const wake = row.wake === null ? undefined : this.wakeRow(row.wake);
    const left = row.state === "sent" ? wake?.handed_at : null;
    // What it did in the turn that a wake-up began came after that left. One that found the item by itself may have
    // worked on the run before it read, in the same turn: there it is what came after the item was raised last.
    const worked = placeOf(wake?.upto ?? raised?.upto);
    return {
      subject: row.subject,
      state: row.state === "waiting" || out ? "coming" : row.state === "dropped" ? "withdrawn" : "told",
      at: Number(left ?? row.settled_at ?? row.at),
      turn: turns.length ? Math.max(...turns) : null,
      askedBefore: turns.some((turn) => !stopped.get(turn, session)),
      after: { ...worked, turn: placeOf(row.state === "seen" ? row.upto : wake?.upto).turn },
    };
  }

  // ---- reading ----

  /**
   * One cheap read: whether there is anything a tick could do: a run that hasn't ended, or a wake-up that is still out,
   * whose message the journal may yet learn about. False wherever Team was never used.
   */
  private active(): boolean {
    const row = this.db
      .prepare(`SELECT EXISTS (SELECT 1 FROM team_runs WHERE state <> 'ended') OR EXISTS (SELECT 1 FROM team_wakes WHERE ${OUTSTANDING}) AS n`)
      .get() as { n: number };
    return Number(row.n) === 1;
  }

  private wakeRow(id: string): WakeRow | undefined {
    return this.db.prepare("SELECT * FROM team_wakes WHERE id = ?").get(id) as WakeRow | undefined;
  }

  private waitingWake(recipient: string): WakeRow | undefined {
    return this.db.prepare("SELECT * FROM team_wakes WHERE recipient = ? AND state = 'waiting'").get(recipient) as WakeRow | undefined;
  }

  /** Whether another wake-up to this recipient than this one is out. */
  private outstanding(recipient: string, id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM team_wakes WHERE recipient = ? AND id <> ? AND ${OUTSTANDING}`).get(recipient, id);
  }

  /** The recipient's waiting causes in a run, oldest first: its own, and the leader's while it leads the run. */
  private waitingCauses(recipient: string, run: TeamRun): CauseRow[] {
    return this.db
      .prepare("SELECT * FROM team_wake_causes WHERE run = ? AND state = 'waiting' AND (recipient = ? OR (recipient IS NULL AND ?)) ORDER BY armed, seq")
      .all(run.id, recipient, run.leaderSession === recipient ? 1 : 0) as unknown as CauseRow[];
  }

  private view(row: WakeRow): TeamWake {
    let causes: WakeCause[] = [];
    if (row.state === "waiting") {
      const run = this.deps.runs.run(row.run);
      if (run) causes = this.waitingCauses(row.recipient, run).map(causeOf);
    } else if (row.causes) causes = JSON.parse(row.causes) as WakeCause[];
    return {
      id: row.id,
      run: row.run,
      recipient: row.recipient,
      causes,
      state: row.state,
      hold: row.hold,
      heldBy: row.hold === "folder-busy" ? this.folderTaken(row.recipient, this.clock(), this.listed.get(row.recipient) ?? null) : null,
      ...((row.hold === "usage-limit" || row.hold === "provider-error") && this.askAgainAt(row.recipient)),
      messageId: row.message,
      createdAt: Number(row.created_at),
      sentAt: row.sent_at === null ? null : Number(row.sent_at),
      ...(row.state === "uncertain" && row.sending_at !== null && { triedAt: Number(row.sending_at) }),
      settledAt: row.settled_at === null ? null : Number(row.settled_at),
    };
  }

  /**
   * Wake-ups, newest first, each with its causes, its state and why it waits: for the owner's page only. Every one
   * that isn't finished is in it, whatever its age, since it waits or holds others: waiting, being sent, sent, or
   * uncertain until the owner dismisses it. `limit` counts the finished ones. Of one run or project, it also has what
   * another run sent to a session that this one's wake-up waits behind (hold `outstanding`).
   */
  list(filter: { run?: string | null; project?: string | null } = {}, limit = 100): TeamWake[] {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100));
    const [asked, of] = filter.run
      ? [[filter.run], (w: string) => `${w}.run = ?`]
      : filter.project
        ? [[filter.project], (w: string) => `(SELECT r.project FROM team_runs r WHERE r.id = ${w}.run) = ?`]
        : [[], () => "1"];
    const open = this.db
      .prepare(
        `SELECT w.* FROM team_wakes w WHERE w.settled_at IS NULL AND (${of("w")} OR (w.state <> 'waiting'
           AND EXISTS (SELECT 1 FROM team_wakes behind WHERE behind.recipient = w.recipient AND behind.state = 'waiting' AND ${of("behind")})))`,
      )
      .all(...asked, ...asked) as unknown as WakeRow[];
    const finished = this.db
      .prepare(`SELECT w.* FROM team_wakes w WHERE w.settled_at IS NOT NULL AND ${of("w")} ORDER BY w.created_at DESC, w.id LIMIT ?`)
      .all(...asked, n) as unknown as WakeRow[];
    return [...open, ...finished].sort((a, b) => Number(b.created_at) - Number(a.created_at) || (a.id < b.id ? -1 : 1)).map((r) => this.view(r));
  }

  wake(id: string): TeamWake | null {
    const row = this.wakeRow(id);
    return row ? this.view(row) : null;
  }

  /**
   * A run's waiting causes that no wake-up waits with now, each with who it is for: null for a leader's cause while the
   * run has no leader. The others are for a session whose one waiting wake-up is for another run, or haven't had a
   * pass yet. For the owner's page, so nothing waits unseen.
   */
  unsent(run: string): Array<{ recipient: string | null; cause: WakeCause }> {
    const view = this.deps.runs.run(run);
    if (!view) return [];
    const rows = this.db.prepare("SELECT * FROM team_wake_causes WHERE run = ? AND state = 'waiting' ORDER BY armed, seq").all(run) as unknown as CauseRow[];
    return rows
      .map((row) => ({ recipient: row.recipient ?? view.leaderSession, cause: causeOf(row) }))
      .filter(({ recipient }) => recipient === null || this.waitingWake(recipient)?.run !== run);
  }

  /**
   * Per provider, whether billing would refuse its deliveries now (Subscription Only with nothing left to use), in
   * billing's own words, or null. For the owner before a run starts and beside it after: wake-ups to such a provider
   * wait with hold `billing`. It reads what the delivery gate itself reads, and changes nothing.
   */
  billing(): Array<{ agent: string; name: string; refuses: string | null }> {
    return this.deps.integrations
      .all()
      .filter((i) => i.delivery)
      .map((i) => ({ agent: i.id, name: i.name ?? i.id, refuses: i.delivery?.nativeBlocked ?? null }));
  }

  // ---- the owner ----

  /**
   * The owner dismisses an uncertain wake-up: it stops holding later ones, and isn't sent again itself. Nobody can
   * tell whether its recipient ever heard of what it was for, so each of its causes that isn't over and nobody has
   * read waits again, for another wake-up: once, since a wake-up is dismissed once.
   */
  dismiss(id: string, now = this.clock()): TeamWake {
    const out = this.tx(() => {
      const row = typeof id === "string" ? this.wakeRow(id) : undefined;
      if (!row) throw new ClaimError("wake-unknown", "There is no such wake-up.");
      if (row.state !== "uncertain" || row.dismissed_at !== null) throw new ClaimError("wake-not-uncertain", "Only an uncertain wake-up can be dismissed.");
      this.db.prepare("UPDATE team_wakes SET dismissed_at = ?, settled_at = ? WHERE id = ?").run(now, now, id);
      const run = this.deps.runs.run(row.run);
      if (run && run.state !== "ended") {
        this.again(id, (c) => this.asked(c, c.recipient ?? run.leaderSession ?? row.recipient, run) !== false);
        // The rest are over. Nobody was told of them for certain, so each waits again if it comes to stand again.
        const over = this.db.prepare("SELECT * FROM team_wake_causes WHERE wake = ? AND state = 'sent'").all(id) as unknown as CauseRow[];
        for (const cause of over) this.drop(cause, run, now);
      }
      return this.view(this.wakeRow(id)!);
    });
    this.deps.onChange?.();
    return out;
  }

  // ---- the recipient's own read ----

  /**
   * The recipient read its tasks, in a project with Team on. In workstreams mode only the original session and
   * assignment can answer a wake, and only for a cause that the read showed. In single mode the session being
   * awake and reading suffices. A read during the handoff is kept until it answers. A wake-up that went for a
   * cause that arose after `mark` (taken before the read) isn't answered.
   *
   * A cause is settled only if this very answer showed it, by its reason's `shows` predicate. The answer is for one
   * project, so it shows nothing of a run elsewhere. A cause that arose after `mark` keeps waiting. A waiting wake-up
   * left with no cause is cancelled.
   *
   * The project's coordinator takes part in no run, and an arbiter in none that asks it, so in workstreams mode their
   * own causes, and only those, are looked for in every run of the project: one read settles what it was shown of all of
   * them, and none of those runs pays for telling it again.
   *
   * `partial`: the answer of another tool, which shows some of what a session is woken for and not the rest of its
   * work (`watching`). It settles what it showed in the same way, and answers a wake-up only when nothing of that
   * wake-up is left unshown.
   */
  seen(recipient: string, answer: Readonly<Record<string, unknown>>, mark: number, now = this.clock(), expectedEpoch?: number, partial = false): void {
    const project = answer.project;
    if (mark <= 0 || typeof project !== "string" || !this.on(project)) return;
    const changed = this.tx(() => {
      let n = 0;
      const scoped = executionMode(this.db, project) === "workstreams";
      const epoch = participationEpoch(this.db, recipient);
      if (expectedEpoch !== undefined && expectedEpoch !== epoch) return false;
      const mine = participantRuns(this.db, recipient);
      const outstanding = this.db.prepare(`SELECT * FROM team_wakes WHERE recipient = ? AND ${OUTSTANDING}`).all(recipient) as unknown as WakeRow[];
      const shown = new Set<string>();
      const open = this.db.prepare("SELECT id FROM team_runs WHERE project = ? AND state <> 'ended'").all(project) as Array<{ id: string }>;
      for (const { id } of open) {
        const outside = scoped && (mine.length !== 1 || mine[0] !== id);
        const run = this.deps.runs.run(id);
        if (!run) continue;
        const rows = this.db
          .prepare(
            `SELECT * FROM team_wake_causes WHERE run = ? AND state IN ('waiting', 'sent') AND armed <= ? AND (recipient = ? OR (recipient IS NULL AND ?))
              ${outside ? `AND reason IN (${OUTSIDERS})` : ""} ORDER BY armed, seq`,
          )
          .all(id, mark, recipient, !outside && run.leaderSession === recipient ? 1 : 0) as unknown as CauseRow[];
        if (!rows.length) continue;
        const settle = this.db.prepare("UPDATE team_wake_causes SET state = 'seen', settled_at = ?, leader = ?, upto = ? WHERE seq = ?");
        const upto = JSON.stringify(this.ledgerPlace(id, recipient));
        for (const row of rows) {
          if (scoped && row.state === "sent" && row.recipient === null && row.leader !== run.leader) continue;
          if (
            scoped &&
            row.wake &&
            !this.db.prepare("SELECT 1 FROM team_wakes WHERE id = ? AND run = ? AND recipient = ? AND recipient_epoch = ?").get(row.wake, id, recipient, epoch)
          )
            continue;
          if (!this.shown(row, recipient, run, answer)) continue;
          if (row.wake) shown.add(row.wake);
          n += Number(settle.run(now, row.recipient === null ? run.leader : null, upto, row.seq).changes);
        }
      }
      for (const row of outstanding) {
        const flight = this.inFlight.get(row.id);
        // Its handoff is over and its result was lost: what the journal says of it is recorded first.
        if (row.state === "sending" && !flight) n += this.record(row, this.journal(row), now, null) ? 1 : 0;
        if (row.recipient_epoch !== null && (!shown.has(row.id) || epoch !== Number(row.recipient_epoch))) continue;
        if (partial && (!shown.has(row.id) || this.db.prepare("SELECT 1 FROM team_wake_causes WHERE wake = ? AND state = 'sent'").get(row.id))) continue;
        if (!this.db.prepare(`SELECT 1 FROM team_wakes WHERE id = ? AND ${SINCE}`).get(row.id, mark)) continue;
        if (flight) flight.read = now;
        else
          n += Number(
            this.db
              .prepare(`UPDATE team_wakes SET state = 'answered', settled_at = ? WHERE id = ?
            AND (state = 'sent' OR (state = 'uncertain' AND dismissed_at IS NULL))`)
              .run(now, row.id).changes,
          );
      }
      const waiting = this.waitingWake(recipient);
      const run = waiting && this.deps.runs.run(waiting.run);
      if (waiting && run && !this.waitingCauses(recipient, run).length) n += this.cancel(waiting.id, now);
      return n;
    });
    if (changed) this.deps.onChange?.();
  }

  /** Whether the project's Team setting, and agents there, are on now. */
  private on(project: string): boolean {
    const settings = this.deps.settings(project);
    return settings.team !== "off" && settings.mode !== "off";
  }

  private journal(row: WakeRow): MessageState | null {
    const message = this.db.prepare("SELECT state FROM agent_messages WHERE id = ?").get(row.message) as { state: MessageState } | undefined;
    return message?.state ?? null;
  }

  private shown(row: CauseRow, recipient: string, run: TeamRun, answer: Readonly<Record<string, unknown>>): boolean {
    try {
      return this.showing.get(row.reason)?.(causeOf(row), recipient, run, answer) === true;
    } catch {
      return false;
    }
  }

  /**
   * list_tasks, watched: the caller's own successful read of a project answers its wake-ups. The tool's answer is
   * untouched, and a failure to record the read never fails the call.
   *
   * `shownBy`: for another tool whose answer shows some of what its caller is woken for, in full: what of it an answer
   * showed, in the words list_tasks says it in, or null for none. A session that read its decisions there isn't woken
   * to read them again.
   */
  watching(tool: AgentTool, shownBy?: (out: Readonly<Record<string, unknown>>) => Record<string, unknown> | null): AgentTool {
    if (tool.name !== TOOL && !shownBy) throw new Error("Only list_tasks answers a wake-up by itself.");
    return {
      ...tool,
      run: async (call) => {
        const mark = this.mark();
        const recipient = `${call.principal.agent}:${call.principal.sessionId}`;
        const epoch = mark > 0 ? participationEpoch(this.db, recipient) : undefined;
        const out = await tool.run(call);
        const showed =
          mark > 0 && shownBy && out && typeof out === "object" ? shownBy(out as Record<string, unknown>) : (out as Record<string, unknown> | null);
        if (mark > 0 && typeof showed?.project === "string") {
          try {
            this.seen(recipient, showed, mark, this.clock(), epoch, !!shownBy);
          } catch (error) {
            console.error("team wake-ups: a read couldn't be recorded:", (error as Error).message);
          }
        }
        return out;
      },
    };
  }

  // ---- the tick ----

  private cancel(id: string, now: number): number {
    return Number(
      this.db.prepare("UPDATE team_wakes SET state = 'cancelled', hold = NULL, settled_at = ? WHERE id = ? AND state = 'waiting'").run(now, id).changes,
    );
  }

  private hold(id: string, hold: WakeHold | null): number {
    return Number(this.db.prepare("UPDATE team_wakes SET hold = ? WHERE id = ? AND state = 'waiting' AND hold IS NOT ?").run(hold, id, hold).changes);
  }

  /** The owning module's word on one cause: null when nobody decides its reason, it isn't for this moment, or that can't be told. */
  private asked(row: CauseRow, recipient: string, run: TeamRun): boolean | null {
    const predicate = this.predicates.get(row.reason);
    if (!predicate) return null;
    try {
      return predicate(causeOf(row), recipient, run) ?? null;
    } catch {
      return null;
    }
  }

  private drop(row: CauseRow, run: TeamRun, now: number): void {
    this.db
      .prepare("UPDATE team_wake_causes SET state = 'dropped', why = 'gone', settled_at = ?, leader = ? WHERE seq = ? AND state IN ('waiting', 'sent')")
      .run(now, row.recipient === null ? run.leader : null, row.seq);
  }

  /**
   * Each of these causes asked by itself. One that no longer stands is dropped. One that can't be acted on at this
   * moment, whose reason nobody decides, or whose predicate failed, is kept and never sent on a guess. Runs inside a
   * transaction.
   */
  private standing(recipient: string, run: TeamRun, causes: CauseRow[], now: number): { send: CauseRow[]; kept: number } {
    const send: CauseRow[] = [];
    let kept = 0;
    for (const row of causes) {
      const stands = this.asked(row, recipient, run);
      if (stands === true) send.push(row);
      else if (stands === null) kept++;
      else this.drop(row, run, now);
    }
    return { send, kept };
  }

  /** Every session with something waiting: causes of its own, a run it leads with a leader's cause, or a waiting wake-up. */
  private recipients(): string[] {
    const out = new Set<string>();
    for (const c of this.db
      .prepare("SELECT run, recipient, MIN(armed) AS first FROM team_wake_causes WHERE state = 'waiting' GROUP BY run, recipient ORDER BY first")
      .all() as Array<{ run: string; recipient: string | null }>) {
      const recipient = c.recipient ?? this.deps.runs.run(c.run)?.leaderSession ?? null;
      if (recipient) out.add(recipient);
    }
    for (const w of this.db.prepare("SELECT recipient FROM team_wakes WHERE state = 'waiting' ORDER BY created_at, id").all() as Array<{ recipient: string }>)
      out.add(w.recipient);
    return [...out];
  }

  /** The runs with something waiting for this recipient, the one whose cause has waited longest first. */
  private runsFor(recipient: string): TeamRun[] {
    const rows = this.db
      .prepare(
        "SELECT run, MIN(armed) AS first FROM team_wake_causes WHERE state = 'waiting' AND (recipient = ? OR recipient IS NULL) GROUP BY run ORDER BY first",
      )
      .all(recipient) as Array<{ run: string }>;
    return rows
      .map(({ run }) => this.deps.runs.run(run))
      .filter((run): run is TeamRun => run !== null && run.state !== "ended")
      .map((run) => ({ run, first: this.waitingCauses(recipient, run)[0]?.armed }))
      .filter((r): r is { run: TeamRun; first: number } => r.first !== undefined)
      .sort((a, b) => Number(a.first) - Number(b.first))
      .map((r) => r.run);
  }

  /**
   * One queue per independent run, oldest cause first within the run. The journal orders actual admissions,
   * even when the wall clock moves backwards or a new engine takes over. A resource hold has no journal row.
   * The ordinary single-mode recipients keep their existing independent decisions.
   */
  private queues(recipients: string[]) {
    const single: string[] = [];
    const runs = new Map<string, { run: string; last: number; waiting: Array<{ recipient: string; outside: boolean }> }>();
    // Without a participant, and with nothing for a coordinator or an arbiter, every run is its project's only one.
    const scoped = `SELECT 1 FROM team_membership WHERE run IS NOT NULL
      UNION ALL SELECT 1 FROM team_wake_causes WHERE state = 'waiting' AND reason IN (${OUTSIDERS}) LIMIT 1`;
    if (!this.db.prepare(scoped).get()) return { single: recipients, scoped: [] };
    const last = this.db.prepare(`SELECT max(m.rowid) AS admission FROM team_wakes w
      JOIN agent_messages m ON m.id = w.message WHERE w.run = ? AND m.state <> 'failed'`);
    // The project's coordinator takes part in no run, and an arbiter in none that asks it. It waits in the queue of
    // every run that has something for it, and in a run's place only that run's causes are looked at and only that run
    // can pay. So a run that can't pay now, or may not, holds up no other's. Where a project has one run there is no
    // order among runs to keep, and an arbiter waits there as the run's own sessions do.
    const paying = this.db.prepare(`SELECT 1 FROM team_wake_causes c JOIN team_runs r ON r.id = c.run AND r.state <> 'ended'
      JOIN team_parallel p ON p.project = r.project WHERE c.recipient = ? AND c.state = 'waiting' AND c.reason IN (${OUTSIDERS}) LIMIT 1`);
    for (const recipient of recipients) {
      const [own] = participantRuns(this.db, recipient);
      const its = own ? [own] : paying.get(recipient) ? this.runsFor(recipient).map((run) => run.id) : [];
      if (!its.length) single.push(recipient);
      for (const run of its) {
        const queue = runs.get(run) ?? { run, last: Number(last.get(run)?.admission ?? 0), waiting: [] };
        queue.waiting.push({ recipient, outside: !own });
        runs.set(run, queue);
      }
    }
    return { single, scoped: this.preferred([...runs.values()].sort((a, b) => a.last - b.last)) };
  }

  /**
   * The project coordinator's order of workstreams (docs/adr/0012-project-coordinator-and-team-conversation.md,
   * "Priority"): a preference of order, never of share. The list is made as it always was, the run admitted longest
   * ago first. Then, for each project with an order, the runs it names that wait and weren't admitted yet in the
   * current rotation exchange places among themselves into that order. Nothing else moves: not a run already served
   * in this rotation, not a run the order doesn't name, not another project's run. So however often the order is
   * edited, no run gets a turn it hasn't earned: an edit never begins a rotation. The next one begins here, at the
   * journal's position now, only when no run of the project both waits and is unserved, whether the order names it
   * or not: which runs an order names decides places, never who is in the rotation. A run that waits and is held stays
   * unserved and keeps its place, and being served never refuses a run that could be admitted: the others go on in
   * turn. With no order recorded the list is returned as it came.
   */
  private preferred<Q extends { run: string; last: number }>(queues: Q[]): Q[] {
    // A ledger from before this table has no order, as a new one has none.
    if (!queues.length || !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'team_priorities'").get()) return queues;
    const orders = this.db.prepare("SELECT project, workstreams, rotation_from FROM team_priorities").all() as Array<{
      project: string;
      workstreams: string;
      rotation_from: number;
    }>;
    if (!orders.length || !queues.length) return queues;
    const place = this.db.prepare("SELECT project, leader_scope FROM team_runs WHERE id = ?");
    const out = [...queues];
    for (const order of orders) {
      const rank = new Map((JSON.parse(order.workstreams) as string[]).map((workstream, i) => [workstream, i]));
      // Who is in a rotation doesn't depend on the order: every waiting run of the project is, named or not. So an
      // order narrowed to one workstream and widened again can't end a rotation early and serve that one twice.
      const waiting = out.flatMap((queue, at) => {
        const run = place.get(queue.run) as { project: string; leader_scope: string } | undefined;
        return run?.project === order.project ? [{ at, queue, rank: rank.get(run.leader_scope) }] : [];
      });
      const named = waiting.filter((n): n is { at: number; queue: Q; rank: number } => n.rank !== undefined);
      if (!named.length) continue;
      let from = Number(order.rotation_from);
      if (waiting.every((n) => n.queue.last > from)) {
        from = Number(this.db.prepare("SELECT coalesce(max(rowid), 0) AS position FROM agent_messages").get()?.position ?? 0);
        this.db.prepare("UPDATE team_priorities SET rotation_from = ? WHERE project = ? AND rotation_from < ?").run(from, order.project, from);
      }
      const unserved = named.filter((n) => n.queue.last <= from);
      const inOrder = [...unserved].sort((a, b) => a.rank - b.rank);
      unserved.forEach((n, i) => {
        out[n.at] = inOrder[i].queue;
      });
    }
    return out;
  }

  /**
   * One pass: follow what is outstanding in the journal, time out what nobody answered, and for each recipient with
   * something waiting, decide whether its wake-up goes now. With no team run anywhere it is one read and nothing
   * else. Run from the engine's housekeeping. A recipient an earlier pass is still deciding for is left to that pass.
   */
  async tick(now = this.clock()): Promise<void> {
    if (this.db.prepare("SELECT 1 FROM team_active_handoffs WHERE started=1 LIMIT 1").get() && (await settleStarted(this.db, this.deps.integrations)))
      this.deps.onChange?.();
    if (!this.active()) return;
    this.turned(now);
    let changed = this.reconcile(now) > 0;
    // Nobody read its tasks in time, or the turn that took the message is over without it.
    const sent = this.db
      .prepare("SELECT w.*, m.state = 'observed' AS taken FROM team_wakes w LEFT JOIN agent_messages m ON m.id = w.message WHERE w.state = 'sent'")
      .all() as unknown as Array<WakeRow & { sent_at: number; handed_at: number; taken: number | null }>;
    const unanswered = this.db.prepare(SET_UNANSWERED);
    for (const w of sent)
      if (
        !this.recent(w.sent_at, now, this.deps.unansweredMs ?? UNANSWERED_MS) ||
        (w.taken && !this.openTurns(now, w.recipient).length && this.turnOf(w.recipient, w.handed_at) === "over")
      )
        changed = unanswered.run(now, w.id).changes > 0 || changed;
    const maybe = this.unrecorded(now);
    // (One that is being handed over is asked about without itself, so nothing is forgotten meanwhile.)
    if (!this.inFlight.size) for (const about of this.word.keys()) if (!maybe.some((u) => u.about === about)) this.word.delete(about);
    await this.ask(maybe);
    // Before the first of them is decided, and before any reset comes: the account doesn't say it any more afterwards.
    for (const recipient of this.recipients()) keepReset(this.db, recipient, now, this.deps.resets);
    const sends: Array<Promise<boolean>> = [];
    const start = (recipient: string, admitted?: () => void, payer?: string) => {
      this.deciding.add(recipient);
      const result = this.consider(recipient, now, admitted, payer)
        .catch((error) => {
          console.error("team wake-ups: a wake-up couldn't be decided:", (error as Error)?.message);
          return false;
        })
        .finally(() => this.deciding.delete(recipient));
      sends.push(result);
      return result;
    };
    const { single, scoped } = this.queues(this.recipients().filter((recipient) => !this.deciding.has(recipient)));
    for (const recipient of single) start(recipient);
    // Order the reservations, not client handoffs. A slow client after admission can't take another slot.
    // Skip held recipients within a run, then rotate on admission so a busy run can't monopolize the next slot.
    while (scoped.length) {
      const queue = scoped.shift()!;
      while (queue.waiting.length) {
        const { recipient, outside } = queue.waiting.shift()!;
        if (this.deciding.has(recipient)) continue;
        const admission = Promise.withResolvers<boolean>();
        void start(recipient, () => admission.resolve(true), outside ? queue.run : undefined).then(() => admission.resolve(false));
        if (await admission.promise) break;
      }
      if (queue.waiting.length) scoped.push(queue);
    }
    for (const result of await Promise.all(sends)) changed ||= result;
    if (changed) this.deps.onChange?.();
  }

  /**
   * The whole decision about one wake-up, for one run: every cause it could go for asked by itself, then every hold
   * there is, in the order of WAKE_HOLDS. It is asked in full whenever a wake-up may go: by the pass, in the transaction
   * that reserves its turn, and right before the handoff. So nothing one of them goes by can be missing from another.
   * What the wake-up itself has written by then doesn't hold it: that it is out, its own turn, its session's place
   * among those that are about to work. Runs inside a transaction, where nothing can change between the reading and
   * what is made of it.
   */
  private decide({ id, recipient, run, causes, client, folderNow, now }: Asked): Decision {
    if (!run || run.state === "ended") return "gone";
    const { send, kept } = this.standing(recipient, run, causes, now);
    if (!send.length && !kept) return "gone";
    const duty = wokenTo(send);
    const to = endpointOf(recipient);
    const delivery = to ? this.deps.integrations.get(to.agent)?.delivery : undefined;
    const session = client?.session ?? null;
    const message = this.wakeRow(id)?.message ?? undefined;
    const gathered = this.deps.limits?.().leaderDigestMs ?? TEAM_DEFAULTS.leaderDigestMs;
    const holds: Record<WakeHold, () => boolean> = {
      // Each cause has a time from which it can be sent. The first of them that comes takes the others along.
      grouping: () =>
        send.length > 0 &&
        send.every((c) =>
          c.not_before !== null
            ? this.recent(Number(c.not_before) - TEAM_DEFAULTS.askAgainMs, now, TEAM_DEFAULTS.askAgainMs)
            : GROUPED.includes(c.reason) && this.recent(Number(c.at), now, gathered),
        ),
      outstanding: () => this.outstanding(recipient, id),
      paused: () => this.deps.runs.pausedAll().paused || run.state === "paused",
      "turn-limit": () => run.turnsUsed - this.ownTurn(id, run.id) >= run.turnLimit,
      busy: () => client?.busy === true || this.inTurn(recipient, now, id),
      closed: () => delivery !== undefined && (session === null || !this.reachable(delivery, to!.sessionId, id, message, duty)),
      "not-ready": () => client?.lacks(toolOf(duty)) === true,
      "usage-limit": () => this.stoppedBy(recipient, now) === "usage-limit",
      "provider-error": () => this.stoppedBy(recipient, now) === "provider-error",
      "sessions-working": () => this.resources(id, now, run.project) === "sessions-working",
      "low-memory": () => this.resources(id, now, run.project) === "low-memory",
      "low-disk": () => this.resources(id, now, run.project) === "low-disk",
      billing: () => Boolean(delivery?.nativeBlocked),
      "not-permitted": () =>
        !send.length ||
        !to ||
        !delivery ||
        !this.permitted(to, folderNow ? folderNow() : (session?.workspace ?? null), run, toolOf(duty)) ||
        this.retrying(recipient, run.id, now),
      "folder-busy": () => this.folderHolds(id, recipient, now, session?.workspace ?? null, run),
    };
    for (const hold of WAKE_HOLDS) {
      if (client === null && CLIENTS.includes(hold)) return "ask";
      if (holds[hold]()) return { hold };
    }
    return { send };
  }

  /** The turn that is reserved in this run for this very wake-up: 1 from its reservation on, 0 before. */
  private ownTurn(id: string, run: string): number {
    const { n } = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM team_turns t JOIN team_wakes w ON w.message = t.message WHERE w.id = ? AND t.run = ? AND t.state IN ('reserved','used')",
      )
      .get(id, run) as { n: number };
    return Number(n);
  }

  /**
   * Notices that the clock was set back since the last pass, by the clock nobody sets, or by a turn record whose time
   * lies ahead: that also shows it after a restart, and for a log read late. Up to where a time may be from before that
   * is stored (`team_wake_clock`), so a restart doesn't lose it.
   */
  private turned(now: number): void {
    const [last, ticks] = [this.clockAt, this.ticks()];
    this.clockAt = { at: now, ticks };
    const stored = () => Number((this.db.prepare("SELECT max(untold) AS at FROM team_wake_clock").get() as { at: number | null }).at ?? 0);
    this.untold = Math.max(this.untold, last ? 0 : stored());
    const due = last ? last.at + Math.max(0, ticks - last.ticks) : 0;
    const back = due - now > CLOCK_SLACK_MS;
    if (back) this.turnedBack = now;
    const ahead = this.db
      .prepare("SELECT max(max(started_at, coalesce(ended_at, 0))) AS at FROM turn_records WHERE id > (SELECT max(id) FROM turn_records) - 100")
      .get() as { at: number | null };
    const until = Math.floor(Math.max(back ? due : 0, Number(ahead.at ?? 0) > now ? Number(ahead.at) : 0));
    if (until <= this.untold) return;
    this.untold = until;
    this.db.prepare("INSERT INTO team_wake_clock(one, untold) VALUES (1, ?) ON CONFLICT(one) DO UPDATE SET untold = max(untold, excluded.untold)").run(until);
  }

  /**
   * The time from which a turn record's own time shows that it came after `at`. Where the clock was set back, a time up
   * to `untold` may be from before that, and shows nothing: not of a time that lies ahead either, since the clock may
   * have been set back more than once. An engine that starts reads that before anything asks here: other modules do so
   * before its first pass (inTurn).
   */
  private comparable(at: number): number {
    if (!this.clockAt) this.turned(this.clock());
    return Math.max(at, this.untold + 1);
  }

  /**
   * Whether something noted at `at` is less than `ms` old. A time that lies ahead was noted before the clock was set
   * back. How old it is can't be told, so it counts, but not for good: from when the clock was found set back.
   */
  private recent(at: number, now: number, ms = SIGN_OF_LIFE_MS): boolean {
    return Math.abs(now - at) < ms || (at > now && now - (this.turnedBack ?? this.began) < ms);
  }

  /** What a session's client says of its open turn, each time the turn records ask it (src/compose.ts, watchTurns). */
  heard(session: string, turnAt: number, found: TurnEvidence): void {
    const before = this.said.get(session);
    const word = before?.turnAt === turnAt ? before : { turnAt, busy: null, running: null };
    if (found === "busy" || found === "running") word[found] = this.clock();
    this.said.set(session, word);
  }

  /**
   * Every open turn record, or `only` one session's, with the folder its turn began in, and since when its session is no
   * longer at work in it: `over` is null while it is. An open record alone isn't work: where a log never says that its turn ended, the record
   * stays open until the session's next turn, which may never come. So a turn whose client was found idle (`idle_at`,
   * src/turn-records.ts) is over, whatever its log gains. Any other is work for SIGN_OF_LIFE_MS after the last sign of
   * life: its beginning, something new in its log or in a file beside it, or its client's own word that it is in the
   * turn. A client asked every 20 seconds gives that word however long the turn is quiet. One that is known to be
   * there, and no more, gives it only where its log has the turn open for certain. So nothing here waits for good on a
   * record that nobody will close. The record itself is given no ending: that is for src/turn-records.ts to say.
   */
  private openTurns(now: number, only: string | null = null): OpenTurn[] {
    const open = this.db
      .prepare(
        `SELECT t.id, t.session, t.folder, t.started_at, t.end_unsure, t.idle_at, s.updated_at,
                (SELECT max(f.mtime) FROM session_files o JOIN files f ON f.path = o.path WHERE o.session = t.session) AS written
           FROM turn_records t LEFT JOIN sessions s ON s.key = t.session
          WHERE t.ended IS NULL AND (?1 IS NULL OR t.session = ?1) ORDER BY t.started_at, t.id`,
      )
      .all(only) as Array<{
      id: number;
      session: string;
      folder: string | null;
      started_at: number;
      end_unsure: number;
      idle_at: number | null;
      updated_at: number | null;
      written: number | null;
    }>;
    return open.map(({ id, session, folder, ...t }) => {
      const word = this.said.get(session);
      const said = word?.turnAt === t.started_at ? word : null;
      const signs = [t.started_at, t.updated_at, t.written, said?.busy, t.end_unsure === 0 ? said?.running : null].filter((at) => typeof at === "number");
      const lives = [...signs, ...(said ? [] : [this.began])].some((at) => this.recent(at, now));
      const last = Math.max(0, ...signs.filter((at) => at <= now));
      const over = t.idle_at !== null ? Math.max(t.idle_at, last) : lives ? null : last ? last + SIGN_OF_LIFE_MS : now;
      return { id, session, folder, began: t.started_at, idle: t.idle_at, over };
    });
  }

  /** The sessions at work now, by their open turns. The others that may be are in `unrecorded`. */
  private atWork(now: number): Array<{ session: string; folder: string | null }> {
    return this.openTurns(now).filter((t) => t.over === null);
  }

  /**
   * A session's open turn that it is no longer at work in, and since when, or null. For what asks whether a session's
   * turns are over (src/team-owed.ts, src/team-work.ts): it asks here, so there is one answer.
   */
  left(session: string, now = this.clock()): { turn: number; at: number } | null {
    const turn = this.openTurns(now, session)[0];
    return turn && turn.over !== null ? { turn: turn.id, at: turn.over } : null;
  }

  /**
   * Whether the session is in a turn, by its last turn record: open, and at work. Or it may be in one that no record
   * tells of. `except`: its wake-up this is asked for, which is no turn yet. What asks whether a silent session is
   * done (src/team-owed.ts, src/team-work.ts) asks here too, so it isn't listed as done with what it is working on.
   */
  inTurn(recipient: string, now: number, except = ""): boolean {
    const turn = lastTurn(this.db, recipient);
    if (turn !== null && turn.endedAt === null && this.atWork(now).some((t) => t.session === recipient)) return true;
    return this.unrecorded(now, except).some((u) => u.session === recipient && !u.over);
  }

  /**
   * Whether the session's client shows it in a turn, asked for this answer. What a client can't say is no turn here:
   * `inTurn` goes by the last signs of it, and whoever acts on a session's silence asks both.
   */
  async working(session: string): Promise<boolean> {
    const to = endpointOf(session);
    const integration = to ? this.deps.integrations.get(to.agent) : undefined;
    if (!to || !integration) return false;
    try {
      if ((await integration.turnEvidence?.(to.sessionId, this.clock())) === "busy") return true;
      return (await integration.delivery?.turnActive?.(to.sessionId)) === true;
    } catch {
      return false;
    }
  }

  /**
   * Sessions that may be at work though no turn record says so, each with the last sign of it. A record is made when
   * the engine reads in the log that a turn began, and that can be long after it did, or never. So this holds from
   * where a wake-up may leave to where the records take over, whatever state the wake-up is in by then:
   *
   * - **A wake-up went to it**, and no turn of its session that began since is recorded. It ends with such a record:
   *   from there on that says whether the session is at work. It also ends if the message never arrived, or if the
   *   owner dismissed it as uncertain and nothing shows that it arrived. The turn that read its tasks can be an
   *   earlier one, with the message still in the client's queue. So a read alone doesn't end this: it is a sign of life.
   * - **It read its tasks**, whoever started that turn, and no turn that was open then or began later is recorded.
   *
   * Without a record it is over (`over`) once its client is found in no turn after it was in one, or once its process
   * is gone. Otherwise nothing counts for longer than SIGN_OF_LIFE_MS after the last sign of life: the wake-up itself,
   * its message seen taken, a read or a report of the session's, its client's word, something new in its log. So a
   * client that says nothing, or an agent whose log marks no turns, holds nothing for good.
   *
   * The clock can be set back between any two of these. A turn then looks older than its wake-up, and an old one newer.
   * So a record's time shows something only where it can't be from before that (`comparable`). What can't be told isn't over: it ends as above, by its client
   * or its time.
   *
   * `except`: the wake-up this is asked for, which doesn't count against itself.
   */
  private unrecorded(now: number, except = ""): Unrecorded[] {
    const written = this.db.prepare(
      `SELECT max(coalesce((SELECT s.updated_at FROM sessions s WHERE s.key = ?1), 0),
                  coalesce((SELECT max(f.mtime) FROM session_files o JOIN files f ON f.path = o.path WHERE o.session = ?1), 0)) AS at`,
    );
    interface Sent {
      session: string;
      id: string;
      /** Its message's place in the journal. */
      seq: number;
      state: WakeState;
      handed_at: number;
      left: number;
      settled_at: number | null;
      taken: number | null;
      queued: number;
    }
    // One at a time is out to a session, so the last says all. In the order they left, which no clock changes.
    const wakes = new Map<string, Sent>();
    for (const w of this.db
      .prepare(
        `SELECT w.recipient AS session, w.id, m.rowid AS seq, w.state, w.handed_at, coalesce(w.sent_at, w.handed_at) AS left, w.settled_at,
                iif(m.state = 'observed', m.updated_at, NULL) AS taken, m.state = 'queued' AS queued
           FROM team_wakes w JOIN agent_messages m ON m.id = w.message
          WHERE w.id <> ? AND w.state <> 'refused' AND m.state <> 'failed' AND (w.dismissed_at IS NULL OR m.state = 'observed') ORDER BY m.rowid`,
      )
      .all(except) as unknown as Sent[])
      wakes.set(w.session, w);
    const reads = new Map(
      (this.db.prepare("SELECT session, seen_at AS at FROM team_sightings").all() as Array<{ session: string; at: number }>).map((r) => [r.session, r.at]),
    );
    const reports = this.reports(now);
    const out: Unrecorded[] = [];
    for (const session of new Set([...wakes.keys(), ...reads.keys()])) {
      const wake = wakes.get(session);
      const answered = wake?.state === "answered";
      // The last read noted, and the one that answered the wake-up. Which is newer the clock may not say, so both count.
      const seen = [reads.get(session) ?? 0, answered ? Number(wake.settled_at) : 0].filter((at) => at > 0);
      const read = seen.join(" ");
      const taken = wake?.taken ?? null;
      const about = `${session} ${wake?.id ?? ""} ${read} ${taken ?? ""}`;
      const word = this.word.get(about);
      const log = Number((written.get(session) as { at: number }).at);
      const signs = [wake?.left, ...seen, taken, reports.get(session), word?.busy, log].filter((at): at is number => typeof at === "number" && at > 0);
      if (!signs.some((at) => this.recent(at, now))) continue;

      const [open] = this.openTurns(now, session);
      const until = open && (open.idle ?? open.over);
      /** Whether a turn that was open at that time, or began later, is recorded. */
      const recorded = (at: number) =>
        (open !== undefined && (open.over === null || Math.max(open.began, until!) >= this.comparable(at))) ||
        this.ended(session, "max(started_at, ended_at) >= ?", this.comparable(at));
      const done = this.finished.get(session) ?? { wake: null, read: "" };
      const reading = done.read !== read && !seen.every(recorded);
      // One that still waits for its handoff started no turn yet, whatever the session does meanwhile.
      const coming =
        wake !== undefined &&
        (wake.state === "sending" ||
          (done.wake !== wake.id &&
            this.turnOf(session, wake.handed_at, open) === null &&
            !(taken !== null && recorded(taken) && (!(answered || reading) || seen.every(recorded)))));
      if (open?.over !== null) this.finished.set(session, { wake: coming ? done.wake : (wake?.id ?? null), read: reading ? done.read : read });
      if (!coming && !reading) continue;

      const inTurn = [...(answered || reading ? seen : []), taken ?? 0, word?.busy ?? 0, reports.get(session) ?? 0];
      const left = coming ? wake.left : 0;
      const lives = this.recent(left, now, this.deps.unansweredMs ?? UNANSWERED_MS) || [...inTurn, log].some((at) => this.recent(at, now));
      if (!lives) continue;
      // While its client has the message in its queue, being idle for a moment is only the time between two turns.
      const settled = !coming || taken !== null || (answered && !wake.queued) || word?.settled === true;
      const over = settled && (word?.out === "gone" || (word?.out === "idle" && (!coming || answered || taken !== null)));
      if (over && wake) this.hadTurn.set(session, wake.seq);
      out.push({ session, about, shown: Math.max(left, ...inTurn), over });
    }
    return out;
  }

  /**
   * What the records say of the turn that took a message handed over at `handed`: null while none is recorded that
   * began since, "over" once one has ended, before the session's open turn began, and "begun" otherwise. One that began
   * while the message still waited, for billing or for the client, isn't the one it started, so the time a turn was
   * reserved for it says nothing here. Where the clock was set back since and it can't be told, it is null, and only
   * the time each of them has counts. The one place for this: what a run was charged for, what nobody answered and
   * who may be at work without a record all ask it.
   */
  private turnOf(session: string, handed: number, open?: OpenTurn): "begun" | "over" | null {
    const from = this.comparable(handed);
    if (this.ended(session, "started_at >= ? AND ended_at <= ?", from, open?.began ?? Number.MAX_SAFE_INTEGER)) return "over";
    return (open !== undefined && open.began >= from) || this.ended(session, "started_at >= ?", from) ? "begun" : null;
  }

  /** Whether a turn of the session that has ended is recorded, of which this holds. */
  private ended(session: string, where: string, ...values: number[]): boolean {
    return !!this.db.prepare(`SELECT 1 FROM turn_records WHERE ${where} AND session = ? AND ended_at IS NOT NULL`).get(...values, session);
  }

  /** When each session last wrote about a task, of the time that a sign of life counts. From the newest back. */
  private reports(now: number): Map<string, number> {
    const out = new Map<string, number>();
    const events = this.db.prepare(
      "SELECT at, iif(json_extract(actor, '$.kind') = 'session', json_extract(actor, '$.session'), NULL) AS session FROM work_events ORDER BY seq DESC",
    );
    for (const { at, session } of events.iterate() as IterableIterator<{ at: number; session: string | null }>) {
      if (!this.recent(Number(at), now)) break;
      if (session !== null && !out.has(session)) out.set(session, Number(at));
    }
    return out;
  }

  /**
   * Asks the client of each of these sessions whether it is in a turn: by what it shows of an open turn
   * (`turnEvidence`), as the turn records do, or where it has none of that, by its delivery's own word. `message`: the
   * one that is being handed over, for which the client may have taken the session already. That is no turn yet.
   */
  private async ask(sessions: readonly Unrecorded[], message?: string): Promise<void> {
    await Promise.all(
      sessions.map(async ({ session, about, shown }) => {
        const to = endpointOf(session);
        const integration = to ? this.deps.integrations.get(to.agent) : undefined;
        if (!to || !integration || this.asking.has(session)) return;
        const word: Word = this.word.get(about) ?? { since: this.ticks(), busy: null, out: null, settled: false };
        this.word.set(about, word);
        this.asking.add(session);
        const [at, ticks] = [this.clock(), this.ticks()];
        let found: TurnEvidence = "unknown";
        try {
          if (integration.turnEvidence) found = await integration.turnEvidence(to.sessionId, shown);
          else {
            const active = await integration.delivery?.turnActive?.(to.sessionId, message);
            found = active === true ? "busy" : active === false ? "idle" : "unknown";
          }
        } catch {
          found = "unknown";
        } finally {
          this.asking.delete(session);
        }
        if (found === "busy") Object.assign(word, { busy: at, since: ticks, out: null, settled: false });
        // It is there, and no more is known: also where its process was gone before.
        else if (found === "running") word.out = word.out === "gone" ? null : word.out;
        else if (found !== "unknown") Object.assign(word, { out: found, settled: at - shown >= QUEUE_EMPTY_MS || ticks - word.since >= QUEUE_EMPTY_MS });
      }),
    );
  }

  /** The sessions that may be at work without a record, and aren't counted by one. */
  private awaited(now: number, except = ""): string[] {
    const working = new Set(this.atWork(now).map((t) => t.session));
    return this.unrecorded(now, except).flatMap((u) => (u.over || working.has(u.session) ? [] : [u.session]));
  }

  /**
   * Where a session may be working now: the folder its log named last, and the one its client has it in, which can be
   * ahead of the log. They differ while a move isn't in the log yet, and then it can be in either. `listed`: the
   * folder its client listed it in at this look. What can't be told is left out.
   */
  private foldersOf(session: string, listed: string | null = null, unrecorded = false): string[] {
    const { cwd } = (this.db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(session) as { cwd: string | null } | undefined) ?? { cwd: null };
    const to = endpointOf(session);
    let now: string | null | undefined;
    try {
      now = to && this.deps.integrations.get(to.agent)?.sessions?.folderNow?.(to.sessionId);
    } catch {
      now = undefined;
    }
    return [cwd, now, listed, ...this.chargedFolders(session, unrecorded)].filter((f) => typeof f === "string");
  }

  /**
   * The folders runs were charged for turns of the session in (team_turns), until those turns are over, in every state
   * in which the message may have arrived: only one that is known not to have (`returned`) was charged for nothing.
   * They are the one its outstanding wake-up went for, and while it is in a turn, or may be in one that no record tells
   * of (`unrecorded`), each whose turn isn't over: not only the last, since that message may still be on its way.
   * Neither its client nor its log may name a folder for it. Over is a turn that began since that message was handed
   * over and ended before the open one began (`turnOf`), and the turn of a message its client had before a wake-up
   * whose turn that client said was over (`hadTurn`), or of that wake-up itself. Where that can't be told, as when the clock was set back, the folder stays.
   */
  private chargedFolders(session: string, unrecorded = false): string[] {
    const out = this.db
      .prepare(
        `SELECT t.folder FROM team_turns t WHERE t.state <> 'returned' AND t.message IN (SELECT message FROM team_wakes WHERE recipient = ? AND ${OUTSTANDING})`,
      )
      .all(session) as Array<{ folder: string }>;
    const [open] = this.openTurns(this.clock(), session);
    if (open || unrecorded) {
      const charged = this.db
        .prepare(
          `SELECT t.folder, coalesce(t.handed_at, t.settled_at) AS handed, m.rowid AS id, m.state IN ('queued', 'observed') AS had FROM agent_messages m JOIN team_turns t ON t.message = m.id AND t.state <> 'returned'
            WHERE m.to_agent || ':' || m.to_session = ? AND m.state <> 'failed' ORDER BY m.rowid DESC`,
        )
        .all(session) as Array<{ folder: string; handed: number | null; id: number; had: number }>;
      const over = (c: (typeof charged)[number]) =>
        (c.had && c.id <= (this.hadTurn.get(session) ?? 0)) || (c.handed !== null && this.turnOf(session, c.handed, open) === "over");
      out.push(...charged.filter((c, i) => (unrecorded && i === 0) || !over(c)));
    }
    return out.map((r) => r.folder);
  }

  /**
   * Another session that has its turn in the recipient's folder now, or may have one there that no record tells of, as
   * one that was sent a wake-up (unrecorded): two turns in one folder leave changes nobody can attribute. A turn of a session at work (atWork) has the folder it
   * began in, which is the one its changes are measured in until it ends (src/turn-changes.ts), and the ones its
   * session may be in by now, where it writes. Where it began isn't always known, as for a turn read from an old log;
   * then it can't be told to be elsewhere, and it counts, whether or not a folder of its session is known. So does one
   * that may be in a turn without a record and of which no folder is known. A session that nothing shows at work holds
   * nothing, and none holds a wake-up for more than half an hour (folderHolds). Null with none.
   *
   * A folder has more names than one: a run counts it by where its path leads, while a client or a log may give its
   * short 8.3 name, or a link to it. So where the names differ, what counts is where they lead.
   */
  private folderTaken(recipient: string, now: number, listed: string | null = null): string | null {
    const mine = this.foldersOf(recipient, listed);
    const led = new Map<string, string>();
    const leads = (folder: string) => {
      if (!led.has(folder)) led.set(folder, this.deps.leadsTo(folder));
      return led.get(folder)!;
    };
    const same = (a: string, b: string) => sameFolder(a, b) || sameFolder(leads(a), leads(b));
    const here = (folders: string[]) => !mine.length || !folders.length || folders.some((f) => mine.some((m) => same(f, m)));
    const turn = this.atWork(now).find((t) => t.session !== recipient && (t.folder === null || here([t.folder, ...this.foldersOf(t.session)])));
    return turn?.session ?? this.awaited(now).find((session) => session !== recipient && here(this.foldersOf(session, null, true))) ?? null;
  }

  /**
   * In scoped mode the checkout must actually be free. Single mode retains its FOLDER_BUSY_MS timeout.
   */
  private folderHolds(id: string, recipient: string, now: number, listed: string | null, run: TeamRun): boolean {
    this.listed.set(recipient, listed);
    const scoped = executionMode(this.db, run.project) === "workstreams";
    if (scoped && checkoutHeld(this.db, run.id, recipient, listed, this.deps.checkout)) return true;
    if (this.folderTaken(recipient, now, listed) === null) return false;
    if (scoped) return true;
    const since = this.wakeRow(id)?.folder_since ?? null;
    if (since === null) this.db.prepare("UPDATE team_wakes SET folder_since = ? WHERE id = ? AND folder_since IS NULL").run(now, id);
    // By the clock nobody sets as well: one that is set back makes the half hour no longer.
    const from = since === null ? undefined : this.heldFrom.get(id);
    if (from === undefined) this.heldFrom.set(id, this.ticks());
    return since === null || (now - Number(since) < FOLDER_BUSY_MS && this.ticks() - (from ?? this.ticks()) < FOLDER_BUSY_MS);
  }

  /**
   * The machine's own holds. Every wake-up allowed before this one, in the same pass or an earlier one, is already
   * recorded and counts: so wake-ups decided together can't pass the limit together.
   */
  /** A blank launch can consume memory alongside pending handoffs. Reuse the same machine limits. */
  workerCapacity(opening: number) {
    return this.resources("", this.clock(), null, opening) === null;
  }
  private resources(id: string, now: number, project: string | null, opening = openingWorkers(this.db)): WakeHold | null {
    const working = this.deps.workingSessions?.() ?? this.atWork(now).length;
    const readings: WakeReadings = {
      workingSessions: working + this.awaited(now, id).length + opening,
      freeMemoryMb: (this.deps.freeMemoryMb ?? freeMemoryMb)(),
      freeDiskMb: this.deps.freeDiskMb?.(project),
    };
    return wakeHold(readings, this.deps.limits?.());
  }

  /**
   * What the session's provider stopped it at, its last turns in a row, or null (src/team-provider-stops.ts). One
   * answer for the hold, for what is asked again (src/team-owed.ts) and for who may be named in its place (src/team-autonomy.ts).
   */
  providerStop(session: string, now = this.clock()): ProviderStop | null {
    return providerStop(this.db, session, now, this.deps.resets);
  }
  /** Why the session isn't asked yet: its provider stopped its last turn, and the time to ask again hasn't come. */
  private stoppedBy(session: string, now: number): ProviderStop["why"] | null {
    const stop = this.providerStop(session, now);
    return stop && this.recent(stop.last, now, stop.wait) ? stop.why : null;
  }
  private askAgainAt(session: string): { askAgainAt?: number } {
    const stop = this.providerStop(session);
    return stop ? { askAgainAt: stop.last + stop.wait } : {};
  }

  /**
   * What the session may be sent for this run, from what stands now and nothing awaited: Team and agents on in the run's
   * project, its access, its place among the sessions that take part, its own project (`project`, undefined when it
   * can't be told) being the run's, and an integration that offers the tool its wake-up names.
   */
  private permitted(to: { agent: string; sessionId: string }, folder: string | null | undefined, run: TeamRun, tool: string): boolean {
    if (!this.on(run.project) || folder === undefined || this.deps.projectNow(folder) !== run.project) return false;
    const principal = { kind: "agent-session" as const, ...to, workspace: null, evidence: [], trust: "routing" as const };
    return (
      this.deps.access.check(principal, to.agent).ok &&
      this.deps.integrations.participation(to.agent, to.sessionId).ok &&
      toolAllowed(this.deps.integrations.get(to.agent), tool)
    );
  }

  /**
   * After definite refusals the same run's causes wait a while: the client said no, and asking at once would only
   * repeat it. Read from this run's own latest wake-ups to the session, so it never holds another run's.
   */
  private retrying(recipient: string, run: string, now: number): boolean {
    const sent = this.db
      .prepare(
        `SELECT w.state, w.settled_at FROM team_wakes w LEFT JOIN agent_messages m ON m.id = w.message
          WHERE w.run = ? AND w.recipient = ? AND w.message IS NOT NULL ORDER BY m.rowid DESC LIMIT 16`,
      )
      .all(run, recipient) as Array<{ state: WakeState; settled_at: number | null }>;
    const refusals = sent.findIndex((w) => w.state !== "refused");
    const n = refusals < 0 ? sent.length : refusals;
    return n > 0 && this.recent(Number(sent[0]!.settled_at), now, Math.min(REFUSED_RETRY_MAX_MS, REFUSED_RETRY_MS * 2 ** (n - 1)));
  }

  /**
   * Whether this session's client is known not to have the tool its wake-up names: its relay started and never
   * connected, it hasn't listed the tools, or its list doesn't have this one. Only a known no holds a wake-up. For
   * many clients nothing can be known before their first call (docs/mcp-readiness.md), and "unknown" sends.
   */
  private async lacks(to: { agent: string; sessionId: string }, workspace: string | null): Promise<ClientReading["lacks"]> {
    try {
      const known = (await this.deps.readiness?.([{ ...to, workspace, listed: true }]))?.get(`${to.agent}:${to.sessionId}`);
      return (tool) => readsTasks(known, tool).state === "missing";
    } catch {
      return () => false;
    }
  }

  /** Readiness for a proposed offer, without sending, starting a turn or advancing any wake. */
  async workerReady(session: string, project: string) {
    const to = endpointOf(session);
    if (!to) return false;
    const i = this.deps.integrations.get(to.agent);
    if (!i?.sessions || !i.delivery) return false;
    const here = await i.sessions.eligibility(to.sessionId);
    if (!here.ok || here.session.agent !== to.agent || here.session.sessionId !== to.sessionId || here.session.workspace !== project) return false;
    // A missing relay observation is common before a first turn. Still require the live authorization reading
    // to cover every worker tool, and reject any contradictory or incomplete observed tool list.
    const readiness = await this.deps.readiness?.([{ ...to, workspace: project, listed: true }]);
    const now = readiness?.get(session);
    if (!now || now.connected.state === false || now.authorized.state !== true || now.advertised.state === false) return false;
    if (
      !["list_tasks", "claim_task", "report_progress", "release_task"].every(
        (name) => now.authorized.tools?.includes(name) && (now.advertised.state !== true || now.advertised.tools?.includes(name)),
      )
    )
      return false;
    const busy = await i.delivery.turnActive?.(to.sessionId);
    return busy === false && this.workerCurrent(session, project);
  }

  workerCurrent(session: string, project: string) {
    const to = endpointOf(session);
    if (!to) return false;
    const i = this.deps.integrations.get(to.agent);
    if (!i?.sessions || !i.delivery || i.delivery.nativeBlocked || !this.deps.integrations.participation(to.agent, to.sessionId).ok) return false;
    if (i.sessions.folderNow && i.sessions.folderNow(to.sessionId) !== project) return false;
    if (!this.deps.access.check({ kind: "agent-session", ...to, workspace: project, evidence: [], trust: "routing" }, to.agent).ok) return false;
    return this.reachable(i.delivery, to.sessionId, "worker", undefined);
  }

  /** Whether the session can be handed a message as it is: nothing here opens one. */
  private reachable(delivery: Delivery, sessionId: string, id: string, message: string | undefined, duty: WokenTo = null): boolean {
    try {
      const available = delivery.availability(sessionId, {
        from: { kind: "system", component: "team-wakes" },
        text: textFor(id, duty),
        ...(message && { message }),
      });
      return available.ok && !available.needsWake;
    } catch {
      return false;
    }
  }

  /**
   * What a decision goes by that only the session's client can say: the one part of it that is waited for, and nothing
   * else is read here. It is read for the pass, and again as the last wait before the handoff. Whether the session is
   * in a turn comes last, since that changes soonest. `id`: the wake-up that is being
   * handed over, once it is.
   */
  private async client(recipient: string, id = ""): Promise<ClientReading> {
    const message = this.wakeRow(id)?.message ?? undefined;
    const to = endpointOf(recipient);
    const integration = to ? this.deps.integrations.get(to.agent) : undefined;
    if (!to || !integration?.delivery) return { busy: false, session: null, lacks: () => false };
    let session: ClientReading["session"] = null;
    try {
      const eligible = await integration.sessions?.eligibility(to.sessionId);
      if (eligible?.ok) session = eligible.session;
    } catch {
      session = null;
    }
    const lacks = session ? await this.lacks(to, session.workspace) : () => false;
    const now = this.clock();
    await this.ask(
      this.unrecorded(now, id).filter((u) => u.session === recipient),
      message,
    );
    let busy = false;
    try {
      busy = (await integration.delivery.turnActive?.(to.sessionId, message)) === true;
    } catch {
      busy = false;
    }
    return { busy, session, lacks };
  }

  /**
   * One recipient: the decision for each run it has causes in (decide), first by the ledger, and where nothing there
   * holds it, once more with its client's own word. Of the runs it can go for, the one that has waited longest is sent.
   * With none, its waiting wake-up stays with its run and says why. Returns whether anything was written.
   *
   * `payer`: this is the project's coordinator or an arbiter, looked at in the place of the run that would pay. Then
   * that run is the only one it can go for now, whatever waits for it elsewhere, and a wake-up that waits for another
   * keeps waiting there unless this one can go.
   */
  private async consider(recipient: string, now: number, admitted?: () => void, payer?: string): Promise<boolean> {
    const look = (client: ClientReading | null) =>
      this.tx(() => {
        const before = this.writes();
        let wake = this.waitingWake(recipient);
        const found: Array<{ run: TeamRun; answer: Exclude<Decision, "gone"> }> = [];
        for (const run of this.runsFor(recipient)) {
          if (payer !== undefined && run.id !== payer) continue;
          const answer = this.decide({ id: wake?.id ?? "", recipient, run, causes: this.waitingCauses(recipient, run), client, now });
          if (answer !== "gone") found.push({ run, answer });
        }
        const [oldest] = found;
        if (oldest) wake ??= this.waitFor(recipient, oldest.run.id, null, now);
        else if (wake && payer !== undefined && this.runsFor(recipient).length) wake = undefined;
        else if (wake) {
          this.cancel(wake.id, now);
          wake = undefined;
        }
        return { found, wake, wrote: this.writes() !== before };
      });
    let client: ClientReading | null = null;
    let { found, wake, wrote } = look(null);
    if (found.some((c) => c.answer === "ask")) {
      client = await this.client(recipient);
      const full = look(client);
      ({ found, wake } = full);
      wrote ||= full.wrote;
    }
    if (!wake) return wrote;
    const { id, run: current } = wake;
    const next = found.find((c) => typeof c.answer === "object" && "send" in c.answer);
    // Held here as well, and it waits for another run already: it stays there, with that run's reason.
    if (!next && payer !== undefined && current !== payer && this.runsFor(recipient).some((r) => r.id === current)) return wrote;
    const shown = next ?? found.find((c) => c.run.id === current) ?? found[0]!;
    const moved = this.place(id, shown.run.id, typeof shown.answer === "object" && "hold" in shown.answer ? shown.answer.hold : null);
    if (!next || !client) return moved || wrote;
    await this.send(id, recipient, client, next.run.id, now, admitted, wokenTo((next.answer as { send: CauseRow[] }).send));
    return true;
  }

  private writes(): number {
    return Number((this.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
  }

  /** A new waiting wake-up for a recipient that has none. */
  private waitFor(recipient: string, run: string, hold: WakeHold | null, now: number, folderSince: number | null = null): WakeRow {
    const id = `w-${randomBytes(6).toString("hex")}`;
    this.db
      .prepare("INSERT INTO team_wakes(id, run, recipient, state, hold, created_at, folder_since) VALUES (?, ?, ?, 'waiting', ?, ?, ?)")
      .run(id, run, recipient, hold, now, folderSince);
    return this.wakeRow(id)!;
  }

  /**
   * Gives a recipient's waiting wake-up to one of its runs, with why it waits. A run that ended meanwhile gets
   * nothing, and a wake-up that stopped waiting meanwhile isn't touched: the next pass reads it all again.
   */
  private place(id: string, run: string, hold: WakeHold | null): boolean {
    return (
      Number(
        this.db
          .prepare(
            `UPDATE team_wakes SET run = ?, hold = ? WHERE id = ? AND state = 'waiting' AND (run IS NOT ? OR hold IS NOT ?)
               AND EXISTS (SELECT 1 FROM team_runs r WHERE r.id = ? AND r.state <> 'ended')`,
          )
          .run(run, hold, id, run, hold, run).changes,
      ) > 0
    );
  }

  /**
   * The send. The messenger decides in one transaction; inside it the wake-up is decided again (`before`), where one
   * allowed before it in this very pass counts, and once every guard and limiter allowed it and the journal holds the
   * message, it becomes `sending` with the causes it goes for (`accepted`). Then come the waits, the last of them for
   * the session's client (`beforeLook`), the last look, the handoff, and what that gave is recorded. `as`: what its
   * text says the session is woken as. If that is another once its turn is reserved, the next pass says it right.
   */
  private async send(
    id: string,
    recipient: string,
    client: ClientReading,
    runId: string,
    now: number,
    admitted?: () => void,
    duty: WokenTo = null,
  ): Promise<void> {
    const to = endpointOf(recipient)!;
    let going: CauseRow[] = [];
    let leader: string | null = null;
    const flight: { read: number | null } = { read: null };
    this.inFlight.set(id, flight);
    // What a look before somebody's earlier message said isn't this one's.
    this.deps.looksAnew?.(recipient);
    let result: EngineSendResult;
    try {
      result = await this.deps.send(
        {
          key: id,
          to,
          text: textFor(id, duty),
          before: () => {
            const row = this.wakeRow(id);
            if (!row || row.state !== "waiting" || row.run !== runId) return "team-wakes:settled";
            const run = this.deps.runs.run(runId);
            if (!run || run.state === "ended") return "team-wakes:run-ended";
            const answer = this.decide({ id, recipient, run, causes: this.waitingCauses(recipient, run), client, now });
            if (answer === "gone") {
              this.cancel(id, now);
              return "team-wakes:no-cause";
            }
            if (answer === "ask" || "hold" in answer) {
              if (answer !== "ask") this.hold(id, answer.hold);
              return "team-wakes:held";
            }
            if (wokenTo(answer.send) !== duty) return "team-wakes:held";
            going = answer.send;
            leader = run.leader;
            return null;
          },
          accepted: (messageId) => {
            this.db
              .prepare(
                `UPDATE team_wakes SET state = 'sending', hold = NULL, message = ?,
                   recipient_epoch = (SELECT b.recipient_epoch FROM team_delivery_bindings b
                     WHERE b.message = ? AND ${duty ? "coalesce(b.run, b.attend_run)" : "b.run"} = team_wakes.run AND b.recipient = team_wakes.recipient),
                   causes = ?, sending_at = ?, handed_at = ?, upto = ? WHERE id = ? AND state = 'waiting'`,
              )
              .run(messageId, messageId, JSON.stringify(going.map(causeOf)), now, now, JSON.stringify(this.ledgerPlace(runId, recipient)), id);
            const sent = this.db.prepare(
              "UPDATE team_wake_causes SET state = 'sent', wake = ?, leader = ?, settled_at = ? WHERE seq = ? AND state = 'waiting'",
            );
            for (const c of going) sent.run(id, c.recipient === null ? leader : null, now, c.seq);
            // A wake-up always costs a turn of its own run. If the limiters placed the session elsewhere and
            // reserved none here, it isn't sent: this takes the message back, and the wake-up waits.
            const turn =
              this.db.prepare("SELECT 1 FROM team_turns WHERE message = ? AND run = ? AND state = 'reserved'").get(messageId, runId) &&
              this.proved(messageId, runId, going);
            if (turn) admitted?.();
            return turn ? undefined : NO_TURN;
          },
          beforeLook: async () => {
            client = await this.client(recipient, id);
          },
          lastLook: ({ folderNow }) => {
            // The message hasn't left yet, whatever the session read so far: only a read from here on answers it.
            flight.read = null;
            const stop = this.look(id, recipient, runId, client, folderNow) ?? (this.deps.unseen?.(recipient) ? UNSEEN : undefined);
            // It leaves now: a turn that began, or was recorded, while this waited isn't the one it starts.
            if (stop === undefined)
              this.db
                .prepare("UPDATE team_wakes SET handed_at = ?, upto = ? WHERE id = ? AND state = 'sending'")
                .run(this.clock(), JSON.stringify(this.ledgerPlace(runId, recipient)), id);
            return stop;
          },
        },
        now,
      );
    } catch (error) {
      // What became of it isn't known here. If it was allowed, it is `sending`, and the next pass records it from
      // the journal: uncertain unless the journal knows better. It is not sent again.
      console.error("team wake-ups: a send didn't finish:", (error as Error).message);
      return;
    } finally {
      this.inFlight.delete(id);
    }
    if ("heldBack" in result) {
      if (result.heldBack === NO_TURN) this.hold(id, "not-permitted");
      if (result.heldBack.startsWith("team-wakes:")) return;
      this.hold(id, holdOf(result));
      return;
    }
    this.tx(() => {
      const row = this.wakeRow(id);
      return row ? this.record(row, result.state, this.clock(), flight.read) : false;
    });
  }

  /**
   * Whether what an allowed delivery was bound to is what its wake-up goes for: a request to rule for an arbiter, and
   * none for anybody else. An arbiter that works in this very run is paid for as one of its own.
   */
  private proved(message: string, run: string, going: readonly CauseRow[]): boolean {
    const asked = going.filter((c) => c.reason === ASKED_TO_RULE).map((c) => c.subject);
    const bound = this.db.prepare("SELECT * FROM team_delivery_bindings WHERE message = ?").get(message);
    const ruling = bound?.attend_arbitration ?? null;
    return asked.length ? bound?.run === run || asked.includes(ruling as string) : ruling === null;
  }

  /**
   * The last look, right before the handoff and after every wait, with nothing awaited from here to it: the whole
   * decision once more, for the causes the wake-up goes for. The messenger has just asked its own switch, guards and
   * the recipient's access again, and the limiters are asked next, which so never reserve a turn of another project's
   * run. Whatever isn't as it was when the send was allowed stops it, also a single cause of several: then its turn
   * comes back, and what still stands of it waits again, each cause by its own time. A leader's cause goes only to the
   * designation it was sent to: without it, it stays with the run for the next leader. A string is the reason it stops.
   */
  private look(id: string, recipient: string, runId: string, client: ClientReading, folderNow: () => string | null | undefined): string | undefined {
    return this.tx(() => {
      const row = this.wakeRow(id);
      // A local client queue may still withdraw a prompt after acceptance, right before starting it.
      if (!row || row.run !== runId || (row.state !== "sending" && row.state !== "sent")) return WITHDRAWN;
      const run = this.deps.runs.run(runId);
      const going = this.db.prepare("SELECT * FROM team_wake_causes WHERE wake = ? AND state = 'sent' ORDER BY armed, seq").all(id) as unknown as CauseRow[];
      const causes = going.filter((c) => c.recipient !== null || (c.leader === run?.leader && run?.leaderSession === recipient));
      const answer = this.decide({ id, recipient, run, causes, client, folderNow, now: this.clock() });
      if (typeof answer === "string") return WITHDRAWN;
      if ("hold" in answer) return stopped(STOPPED[answer.hold]);
      return answer.send.length === (JSON.parse(row.causes!) as unknown[]).length ? undefined : CHANGED;
    });
  }

  /**
   * What the journal says of an outstanding wake-up's message, written on the wake-up. `null`: the journal no longer
   * has it. A definite refusal, whenever it is learned, means it never arrived: its causes wait again. `read`: when the
   * recipient read its tasks during the handoff this process just finished. It answers the wake-up whether the client
   * queued it or nobody can tell. Runs inside a transaction.
   */
  private record(row: WakeRow, journal: MessageState | null, now: number, read: number | null, journalAt?: number | null): boolean {
    const arrived = ARRIVED.includes(journal);
    if (journal === "failed") {
      this.db.prepare("UPDATE team_wakes SET state = 'refused', settled_at = ? WHERE id = ?").run(now, row.id);
      this.back(row, now);
      return true;
    }
    if (row.state === "sending") {
      if (read !== null)
        this.db.prepare("UPDATE team_wakes SET state = 'answered', sent_at = ?, settled_at = ? WHERE id = ?").run(arrived ? now : null, read, row.id);
      else if (arrived) this.db.prepare("UPDATE team_wakes SET state = 'sent', sent_at = ? WHERE id = ?").run(now, row.id);
      else this.db.prepare("UPDATE team_wakes SET state = 'uncertain' WHERE id = ?").run(row.id);
      return true;
    }
    if (row.state === "sent" && journal === "uncertain") {
      // After sleep the follower can run first. A wake already due unanswered before the journal lost
      // confirmation stays due. Uncertainty recorded during its answer window still holds it indefinitely.
      if (row.sent_at !== null && journalAt != null && Math.min(now, journalAt) - row.sent_at >= (this.deps.unansweredMs ?? UNANSWERED_MS))
        return this.db.prepare(SET_UNANSWERED).run(now, row.id).changes > 0;
      this.db.prepare("UPDATE team_wakes SET state = 'uncertain' WHERE id = ?").run(row.id);
      return true;
    }
    // It arrived after all: from now it has its time to be answered.
    if (row.state === "uncertain" && arrived) {
      this.db.prepare("UPDATE team_wakes SET state = 'sent', sent_at = ? WHERE id = ?").run(now, row.id);
      return true;
    }
    return false;
  }

  /** The causes a wake-up went for and nobody has seen wait again: all of them, or those `which` says. Returns how many. */
  private again(wake: string, which: (cause: CauseRow) => boolean = () => true): number {
    const armed = this.nextArmed();
    const wait = this.db.prepare("UPDATE team_wake_causes SET state = 'waiting', wake = NULL, leader = NULL, settled_at = NULL, armed = ? WHERE seq = ?");
    const rows = this.db.prepare("SELECT * FROM team_wake_causes WHERE wake = ? AND state = 'sent' ORDER BY armed, seq").all(wake) as unknown as CauseRow[];
    return rows.filter(which).reduce((n, c) => n + Number(wait.run(armed, c.seq).changes), 0);
  }

  /** A wake-up's message definitely never arrived: what it went for waits again, in a wake-up of its own. */
  private back(row: WakeRow, now: number): boolean {
    const run = this.deps.runs.run(row.run);
    if (!run || run.state === "ended") return false;
    const back = this.again(row.id);
    if (back && !this.waitingWake(row.recipient) && this.waitingCauses(row.recipient, run).length)
      this.waitFor(row.recipient, run.id, "not-permitted", now, row.folder_since);
    return back > 0;
  }

  /**
   * Every outstanding wake-up follows its message in the journal until it settles. One found `sending` that this
   * process isn't handing over was left by an engine that stopped after the send was allowed, or its handoff's result
   * was lost: a message the journal still has as accepted may or may not have arrived, so it is `uncertain`. A wake-up
   * already settled stays as it is, but if the journal learns only then that its message definitely failed, the causes
   * nobody has seen wait again. Nothing is sent again here. Run at start, and by each pass.
   */
  reconcile(now = this.clock()): number {
    const outstanding = (
      this.db
        .prepare(
          `SELECT w.*, m.state AS journal, m.updated_at AS journalAt FROM team_wakes w
            LEFT JOIN agent_messages m ON m.id = w.message WHERE ${OUTSTANDING.replaceAll("state", "w.state").replaceAll("dismissed_at", "w.dismissed_at")}`,
        )
        .all() as unknown as Array<WakeRow & { journal: MessageState | null; journalAt: number | null }>
    ).filter((r) => !this.inFlight.has(r.id));
    const failed = this.db
      .prepare(
        `SELECT DISTINCT w.* FROM team_wake_causes c JOIN team_wakes w ON w.id = c.wake JOIN agent_messages m ON m.id = w.message
          WHERE c.state = 'sent' AND m.state = 'failed' AND w.settled_at IS NOT NULL`,
      )
      .all() as unknown as WakeRow[];
    if (!outstanding.length && !failed.length) return 0;
    return this.tx(() => {
      let n = 0;
      for (const row of outstanding) if (this.record(row, row.journal, now, null, row.journalAt)) n++;
      for (const row of failed) if (this.back(row, now)) n++;
      return n;
    });
  }
}

/**
 * What each refusal of the turn limit is to a wake-up: whose recipient is in another project now, or can't be placed,
 * is decided again from where the session is then, and no turn is used. The rest are for messages of agents' own.
 */
const REFUSED: Record<keyof typeof TEAM_REFUSALS, WakeHold> = {
  pausedAll: "paused",
  runPaused: "paused",
  turnLimit: "turn-limit",
  unplaced: "not-permitted",
  recipientMoved: "not-permitted",
  senderMoved: "not-permitted",
  senderUnplaced: "not-permitted",
  textExpired: "not-permitted",
};

/** Why the messenger held a wake-up back, as the hold the owner reads. */
function holdOf(result: { heldBack: string; reason: string }): WakeHold {
  if (result.heldBack === "unavailable" || result.heldBack === "recipient-available") return "closed";
  if (result.heldBack === "native-billing") return "billing";
  const refusal = (Object.keys(REFUSED) as Array<keyof typeof TEAM_REFUSALS>).find((why) => TEAM_REFUSALS[why] === result.reason);
  return refusal ? REFUSED[refusal] : "not-permitted";
}
