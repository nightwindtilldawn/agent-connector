// Team, milestone 6: what a session has to do in a run now (docs/adr/0007-team-coordination-loop.md, "One answer to
// what a session owes"; docs/team.md).
//
// Everything that asks a session for something reads this and nothing else: the causes raised with an event
// (TeamWork, src/team-work.ts), the wake-ups before a send and at the last look (teamStands there, for
// src/team-wakes.ts), what is raised once more when a turn has ended (src/team-owed.ts), and the owner's list of what
// is stuck. So what a session is woken for, what it is asked again and what the owner is shown can't differ.
//
// Each item is a call the session can make, with the answer that call would get now. That answer is the tool's own
// (WorkClaims.refuses), asked each time: nothing here says a second time who may do what. A plain read: it records
// nothing, sends nothing and starts no turn.
import { TEAM_DEFAULTS } from "./api-types.ts";
import { actedOn, waitsOnBlocker } from "./team-blockers.ts";
import { needsPlan } from "./team-plans.ts";
import { standingHold } from "./team-review-rounds.ts";
import { BACKGROUND_WAIT, dueBy, openWait } from "./team-waits.ts";
import { ownersStep, type Stall, teamTask, type TeamWorkHost } from "./team-work.ts";

/**
 * Why the call would be refused now. `no`: it isn't the session's to do, whatever it does, so nobody asks it.
 * `later`: that ends by itself. `unknown`: it can't be told now. Neither of those two is the end of anything: what is
 * asked for waits, and is tried again.
 */
export interface Stop {
  why: string;
  how: "no" | "later" | "unknown";
}

/** One thing a session has to do in a run now. */
export interface Owed {
  reason: Stall["reason"];
  /** The offer, the claim, the verdict that asks for changes, the proposal, or the run for a plan. */
  record: string;
  /**
   * The event that made it the session's to do, which is what a cause is named by: the record, or "<record>:<event>".
   * A cause, a wake-up on its way and a stall stand only for the event they were raised for: a session named again,
   * or answered again, is asked for that.
   */
  subject: string;
  session: string;
  run: string;
  task: string | null;
  /** Since when, where no event tells the session: a claim it took itself. */
  since: number | null;
  /** Not before this time, where a message has just begun a turn of the session itself. */
  notBefore: number | null;
  /**
   * Its time came sooner than was known when its event arose: a wait that a result ended before the time its holder
   * gave. A cause that waits for the event takes the earlier time (TeamWakes.arise). The event is the same one.
   */
  sooner?: true;
  stop: Stop | null;
}

/** What the session's call names, for the tool's checks. */
export type Asked = Pick<Owed, "reason" | "record" | "session" | "run" | "task">;

/**
 * What each session has to do in a run now: in the whole run, on one task, or with `null` for the run itself. A task
 * whose next step is the owner's, or that isn't at the revision the owner approved, asks nothing of a session. Nor
 * does one held after review rounds without progress. One the owner will complete does: its work and its review are
 * still to be done.
 *
 * In a task's own order: accept the offer; then, for whoever holds it, propose its completion; then, for the reviewer
 * it names, one verdict on the proposal, given since the owner last changed the reviewer. Changes are asked for by the
 * verdict the task is decided by (WorkReviews.deciding) and by no other: a later approval, or a reviewer who has been
 * replaced since, asks for nothing. A holder that reported the claim blocked has nothing to do on it, sent back or
 * not, until somebody else acted on that (src/team-blockers.ts). Then it is asked anew.
 */
export function owes(host: TeamWorkHost, run: string, task?: string | null): Owed[] {
  const { db } = host;
  const out: Owed[] = [];
  /**
   * `unless`: why it isn't asked for now where the tool itself would take the call. `first`: that reason stands
   * whatever the tool would say. A wait that hasn't run out is such a one: nothing is asked of its holder until then,
   * so whether its tool would take a call now is no question yet, and no reason to list the task or to call it gone.
   */
  const add = (o: Omit<Owed, "stop" | "run" | "notBefore">, notBefore: number | null = null, unless: Stop | null = null, first = false) =>
    out.push({ ...o, run, notBefore, stop: first && unless ? unless : (host.refuses({ ...o, run }) ?? unless) });
  if (task == null) {
    const leader = db
      .prepare("SELECT d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader AND d.state = 'live' WHERE r.id = ? AND r.state <> 'ended'")
      .get(run) as { session: string } | undefined;
    if (leader && needsPlan(db, run)) {
      // However often it was asked for, one plan is needed: the request that stands is the last.
      const last = db
        .prepare("SELECT subject FROM team_wake_causes WHERE run = ? AND reason = 'plan-requested' ORDER BY armed DESC, seq DESC LIMIT 1")
        .get(run) as { subject: string } | undefined;
      add({ reason: "plan-requested", record: run, subject: last?.subject ?? run, session: leader.session, task: null, since: null });
    }
    if (task === null) return out;
  }
  const tasks = task ? [{ task }] : (db.prepare("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position").all(run) as Array<{ task: string }>);
  for (const { task: id } of tasks) {
    const t = teamTask(db, id);
    if (t?.run !== run || !t.approved || ownersStep(t) || host.task(id)?.status !== "open") continue;
    // Held after review rounds without progress: nobody is asked for another round of the same until its leader, an
    // arbiter or the owner has ended that (src/team-review-rounds.ts).
    if (standingHold(db, id)) continue;
    const offer = db
      .prepare(`SELECT o.id,o.session FROM work_offers o WHERE o.task=? AND o.state='pending' AND
      (o.maker='plan' OR (EXISTS(SELECT 1 FROM team_worker_requests r JOIN team_worker_grants g ON g.id=r.permission AND g.revoked IS NULL
        WHERE r.offer=o.id AND r.run=? AND r.action='assign' AND r.state='assigned')
      AND NOT EXISTS(SELECT 1 FROM work_claim_requests c WHERE c.task=o.task AND c.session=o.session AND c.state='pending')))`)
      .get(id, run) as { id: string; session: string } | undefined;
    if (offer) add({ reason: "task-offered", record: offer.id, subject: offer.id, session: offer.session, task: id, since: null });
    const claim = db.prepare("SELECT id, session, acquired_at FROM work_claims WHERE task = ? AND state = 'active'").get(id) as
      | { id: string; session: string; acquired_at: number }
      | undefined;
    if (!claim) continue;
    const waits = waitsOnBlocker(db, t);
    const answered = actedOn(db, claim.id);
    // Something its holder started that finishes by itself (src/team-waits.ts). The end of that wait is an event of
    // its own: until then the work isn't asked for and no turn that ends without it is a stall, and from then on the
    // holder is asked for it as for anything it is told of. A result that ends it early ends only the wait: what the
    // holder is asked for is the same work, and the result is nobody's approval.
    const background = openWait(db, claim.id);
    /** What its holder has to do, for the event `from` (null: none tells it of its own claim), or for what was done about its blocker since. */
    const holds = (reason: "work-open" | "changes-requested", record: string, from: number | null, since: number | null) => {
      if (waits) return;
      const anew = answered !== null && answered.seq > (from ?? 0) ? answered : null;
      // A message begins a turn of its own, also where it doesn't ask for the item anew.
      const later = answered?.message == null ? null : answered.message + TEAM_DEFAULTS.askAgainMs;
      if (background) {
        // Due when the time its holder gave has come, or before that by what the checks it waits on came to (dueBy).
        const seen = host.checks?.(background) ?? null;
        const due = dueBy(background, host.clock(), seen);
        // From when it can be told: the time its holder gave, or when the result that ends it sooner was found. What
        // else holds it back (a message that begins a turn of its own) holds it back as before.
        const early = due === "result" && seen !== null;
        const from = early ? seen.at : background.until;
        add(
          {
            reason,
            record,
            subject: `${record}:wait-${background.id}`,
            session: claim.session,
            task: id,
            since: null,
            ...(early && { sooner: true as const }),
          },
          Math.max(later ?? 0, from),
          due === null ? { why: BACKGROUND_WAIT, how: "later" } : null,
          true,
        );
        return;
      }
      const subject = anew ? `${record}:${anew.name}` : record;
      add({ reason, record, subject, session: claim.session, task: id, since: anew ? null : since }, later);
    };
    const proposal = db.prepare("SELECT id FROM work_proposals WHERE claim = ? AND state = 'pending' AND revision = ?").get(claim.id, t.revision) as
      | { id: string }
      | undefined;
    if (!proposal) {
      holds("work-open", claim.id, null, Number(claim.acquired_at));
      continue;
    }
    const verdict = host.reviews.deciding({ id: proposal.id, task: id }, host.settings(t.project));
    if (verdict?.state === "changes-requested") holds("changes-requested", verdict.id, host.reviews.verdictEvent(verdict.id), null);
    if (t.reviewer === null || host.reviews.standing(proposal.id).some((v) => v.session === t.reviewer)) continue;
    // Named since the proposal was made: that is an event of its own, and a session named again is asked again.
    const { seq } = db.prepare("SELECT min(seq) AS seq FROM work_events WHERE proposal = ?").get(proposal.id) as { seq: number | null };
    const subject = t.cutoff !== null && t.cutoff > Number(seq) ? `${proposal.id}:${t.cutoff}` : proposal.id;
    add({ reason: "review-ready", record: proposal.id, subject, session: t.reviewer, task: id, since: null });
  }
  return out;
}
