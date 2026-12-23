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
import { needsPlan } from "./team-plans.ts";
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
  /** The event that made it the session's to do, which is what a cause is named by: the record, or the record and more. */
  subject: string;
  session: string;
  run: string;
  task: string | null;
  /** Since when, where no event tells the session: a claim it took itself. */
  since: number | null;
  stop: Stop | null;
}

/** What the session's call names, for the tool's checks. */
export type Asked = Pick<Owed, "reason" | "record" | "session" | "run" | "task">;

/**
 * What each session has to do in a run now: in the whole run, on one task, or with `null` for the run itself. A task
 * whose next step is the owner's, or that isn't at the revision the owner approved, asks nothing of a session. One the
 * owner will complete does: its work and its review are still to be done.
 *
 * In a task's own order: accept the offer; then, for whoever holds it, propose its completion, unless it reported the
 * claim blocked; then, for the reviewer it names, one verdict on the proposal, given since the owner last changed the
 * reviewer. Changes are asked for by the verdict the task is decided by (WorkReviews.deciding) and by no other: a
 * later approval, or a reviewer who has been replaced since, asks for nothing.
 */
export function owes(host: TeamWorkHost, run: string, task?: string | null): Owed[] {
  const { db } = host;
  const out: Owed[] = [];
  const add = (o: Omit<Owed, "stop" | "run">) => out.push({ ...o, run, stop: host.refuses({ ...o, run }) });
  if (task == null) {
    const leader = db
      .prepare("SELECT d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader AND d.state = 'live' WHERE r.id = ? AND r.state <> 'ended'")
      .get(run) as { session: string } | undefined;
    if (leader && needsPlan(db, run)) add({ reason: "plan-requested", record: run, subject: run, session: leader.session, task: null, since: null });
    if (task === null) return out;
  }
  const tasks = task ? [{ task }] : (db.prepare("SELECT task FROM team_run_tasks WHERE run = ? ORDER BY position").all(run) as Array<{ task: string }>);
  for (const { task: id } of tasks) {
    const t = teamTask(db, id);
    if (t?.run !== run || !t.approved || ownersStep(t) || host.task(id)?.status !== "open") continue;
    const offer = db.prepare("SELECT id, session FROM work_offers WHERE task = ? AND state = 'pending' AND maker = 'plan'").get(id) as
      | { id: string; session: string }
      | undefined;
    if (offer) add({ reason: "task-offered", record: offer.id, subject: offer.id, session: offer.session, task: id, since: null });
    const claim = db.prepare("SELECT id, session, progress, acquired_at FROM work_claims WHERE task = ? AND state = 'active'").get(id) as
      | { id: string; session: string; progress: string; acquired_at: number }
      | undefined;
    if (!claim) continue;
    const proposal = db.prepare("SELECT id FROM work_proposals WHERE claim = ? AND state = 'pending' AND revision = ?").get(claim.id, t.revision) as
      | { id: string }
      | undefined;
    if (!proposal) {
      if (claim.progress !== "blocked")
        add({ reason: "work-open", record: claim.id, subject: claim.id, session: claim.session, task: id, since: Number(claim.acquired_at) });
      continue;
    }
    const verdict = host.reviews.deciding({ id: proposal.id, task: id }, host.settings(t.project));
    if (verdict?.state === "changes-requested")
      add({ reason: "changes-requested", record: verdict.id, subject: verdict.id, session: claim.session, task: id, since: null });
    if (t.reviewer === null || host.reviews.standing(proposal.id).some((v) => v.session === t.reviewer)) continue;
    // Named since the proposal was made: that is an event of its own, and a session named again is asked again.
    const { seq } = db.prepare("SELECT min(seq) AS seq FROM work_events WHERE proposal = ?").get(proposal.id) as { seq: number | null };
    const subject = t.cutoff !== null && t.cutoff > Number(seq) ? `${proposal.id}:${t.cutoff}` : proposal.id;
    add({ reason: "review-ready", record: proposal.id, subject, session: t.reviewer, task: id, since: null });
  }
  return out;
}
