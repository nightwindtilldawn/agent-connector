// The test standing in for Team's wake-ups, until milestone M6 builds them (docs/adr/0007-team-coordination-loop.md,
// "Wake-ups"). Today the engine offers, reserves, reviews and completes by itself, and tells nobody: a session learns
// of its work at its next turn, and nothing starts that turn. A nudge starts it, and does nothing else.
//
// - It goes to the session the record's table names, for the events in that table that ask somebody to act. A
//   finished task and a decided plan ask nobody, so no nudge is given for them.
// - It is chosen from what the owner's page shows and from which test sessions are in a turn, never from the engine's
//   parts. It carries nothing: the session finds its work in its own list_tasks, as a woken one must.
// - One event is nudged for once. Several for one session are one nudge.
// - It is not given while everything or the run is paused, or once the run's turns are used up.
// - It waits while another session's turn is open in the same folder, for at most FOLDER_BUSY_MS.
// - When a session's turn ends, whatever it still owes the run is raised again if that turn made progress, or if it
//   never was raised again before: an offer it still has, a claim it left unfinished, a proposal it is named to review
//   and gave no verdict on, a plan it was asked for. Otherwise that is stalled: the leader is told once, but of its own
//   plan request, which is for the owner alone to see.
// - Each is counted and its turn is marked as one (`woken: ["nudge"]`), and problems() names every run that had any.
//
// These are the rules a wake-up will follow, so the scripts don't change when M6 lands. They are the stand-in's own
// until then, and prove nothing of the engine: that it holds deliveries is tested with real ones.
import type { Harness, ShownRun } from "./harness.ts";

/** The longest a nudge waits for other turns in its session's folder to end. */
export const FOLDER_BUSY_MS = 30 * 60_000;

export type NudgeReason = "plan-requested" | "task-offered" | "review-ready" | "changes-requested" | "claim-unfinished" | "task-blocked" | "task-stalled";

interface Cause {
  reason: NudgeReason;
  /** The record it is about: a plan or run, an offer, a proposal, a review or a claim. */
  subject: string;
}

export interface Nudge {
  session: string;
  causes: Cause[];
}

/** What a session can owe the run once its turn is over. */
const OWED: ReadonlySet<NudgeReason> = new Set(["plan-requested", "task-offered", "review-ready", "claim-unfinished"]);

/** The answers of a call that changed the run's work, for the tools that can: what "made progress" means here. */
const WORK_DONE: Readonly<Record<string, readonly string[]>> = {
  claim_task: ["active"],
  report_progress: ["ok"],
  release_task: ["ok"],
  review_task: ["ok"],
  propose_plan: ["received"],
};

export class Nudges {
  readonly given: Nudge[] = [];
  /** Each time a nudge had to wait for another turn in its session's folder. */
  readonly waited: string[] = [];
  /** What was raised again and got no progress since: the leader was told of each but a plan request. */
  readonly stalled: Cause[] = [];
  private readonly h: Harness;
  private readonly project: string;
  private readonly done = new Set<string>();
  /** How often each thing a session owes was raised again, by its subject. */
  private readonly again = new Map<string, number>();
  private readonly turnsSeen = new Set<string>();
  private readonly waitingSince = new Map<string, number>();

  constructor(h: Harness, project: string) {
    this.h = h;
    this.project = project;
  }

  /** The nudges given so far, each as its reasons, in order: what the test did in the engine's place. */
  get reasons(): string[] {
    return this.given.map((n) => n.causes.map((c) => c.reason).join("+"));
  }

  private key(session: string, c: Cause): string {
    return `${session} ${c.reason} ${c.subject} ${this.again.get(c.subject) ?? 0}`;
  }

  /** What stands for somebody now, as the owner's page shows it, whoever was nudged for it before. */
  private async standing(run: ShownRun): Promise<Array<Cause & { session: string }>> {
    const out: Array<Cause & { session: string }> = [];
    const leader = (reason: NudgeReason, subject: string) => {
      if (run.leaderSession) out.push({ session: run.leaderSession, reason, subject });
    };
    const { needsPlan, plans } = await this.h.owner.plans(run.id);
    // Asked of whoever leads now: another leader is asked again.
    if (needsPlan) leader("plan-requested", `${plans[0]?.id ?? run.id}:${run.leader}`);
    for (const w of run.work) {
      if (w.status !== "open" || !w.applies || w.revision !== w.approvedRevision) continue;
      if (w.offer?.state === "pending") out.push({ session: w.offer.to, reason: "task-offered", subject: w.offer.id });
      if (w.listed) leader("task-stalled", `${w.task}:${w.listed.reason}:${w.listed.at}`);
      const live = w.claim?.state === "active" ? w.claim : null;
      if (!live) continue;
      if (live.progress === "blocked") leader("task-blocked", live.id);
      const pending = w.proposal?.state === "pending" ? w.proposal : null;
      const last = w.reviews.at(-1);
      const sentBack = pending && last?.verdict === "changes-requested" && last.counts ? last : null;
      if (pending && w.reviewer && !w.reviews.some((r) => r.reviewer === w.reviewer))
        out.push({ session: w.reviewer, reason: "review-ready", subject: pending.id });
      // After two change requests in a row the engine sends nothing more for the task.
      if (w.needsOwner.includes("disagreement")) continue;
      const fix: Cause | null = sentBack && { reason: "changes-requested", subject: sentBack.id };
      if (fix) out.push({ session: live.session, ...fix });
      // Unfinished: held, not reported blocked, and nothing of it waits for a review. Never raised by itself: only a
      // turn that ends with it raises it (turnsEnded).
      if (live.progress !== "blocked" && (!pending || (fix && this.done.has(this.key(live.session, fix)))))
        out.push({ session: live.session, reason: "claim-unfinished", subject: live.id });
    }
    return out;
  }

  /** For each session whose turn ended since this last looked: what it still owes is raised again, or is stalled. */
  private turnsEnded(standing: ReadonlyArray<Cause & { session: string }>) {
    const progress = new Map<string, boolean>();
    for (const t of this.h.agents.trace) {
      const id = `${t.session} ${t.turn}`;
      if (this.turnsSeen.has(id) || this.h.agents.inTurn(t.session)) continue;
      this.turnsSeen.add(id);
      const did = t.calls.some((c) => WORK_DONE[c.tool]?.includes(c.outcome));
      progress.set(t.session, did || progress.get(t.session) === true);
    }
    for (const c of standing) {
      const did = progress.get(c.session);
      if (did === undefined || !OWED.has(c.reason)) continue;
      // What nobody was nudged for yet is new, not left undone. A claim is only ever raised here.
      if (c.reason !== "claim-unfinished" && !this.done.has(this.key(c.session, c))) continue;
      const before = this.again.get(c.subject) ?? 0;
      if (did || before === 0) this.again.set(c.subject, before + 1);
      else if (!this.stalled.some((s) => s.subject === c.subject)) this.stalled.push({ reason: c.reason, subject: c.subject });
    }
  }

  /**
   * Nudges each session something new stands for, and returns how many. A closed session isn't nudged, and is once it
   * is open again; one whose folder is busy is once it no longer is, or has waited long enough.
   */
  async give(): Promise<number> {
    const { pausedAll, runs } = await this.h.owner.runsPage(this.project);
    const run = runs.find((r) => r.state !== "ended");
    if (!run || pausedAll.paused || run.state === "paused" || run.turnsUsed >= run.turnLimit) return 0;
    const standing = await this.standing(run);
    this.turnsEnded(standing);
    if (run.leaderSession)
      for (const { reason, subject } of this.stalled)
        if (reason !== "plan-requested" && standing.some((c) => c.subject === subject))
          standing.push({ session: run.leaderSession, reason: "task-stalled", subject });
    const bySession = new Map<string, Cause[]>();
    for (const { session, ...cause } of standing) {
      if (cause.reason === "claim-unfinished" && !this.again.has(cause.subject)) continue;
      if (!this.done.has(this.key(session, cause))) bySession.set(session, [...(bySession.get(session) ?? []), cause]);
    }
    let gave = 0;
    for (const [session, causes] of bySession) {
      if (this.h.agents.folderBusy(session)) {
        const since = this.waitingSince.get(session);
        if (since === undefined) {
          this.waitingSince.set(session, this.h.now());
          this.waited.push(session);
        }
        if (this.h.now() - (since ?? this.h.now()) < FOLDER_BUSY_MS) continue;
      }
      if (!this.h.agents.nudge(session, `nudge-${this.given.length + 1}`)) continue;
      gave++;
      this.waitingSince.delete(session);
      this.given.push({ session, causes });
      for (const c of causes) this.done.add(this.key(session, c));
    }
    return gave;
  }

  /** Runs until nothing is left to do: the harness's settle(), and a nudge wherever only a wake-up is missing. */
  async settle(options?: Parameters<Harness["settle"]>[0]): Promise<void> {
    do await this.h.settle(options);
    while (this.h.running && (await this.give()));
  }
}
