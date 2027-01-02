// ADR 0009. Scope comes from the recorded run and delegation, never from the room's
// filter, automatic placement, a branch name, or a thread marker.
import type { Integrations } from "./messaging/integration.ts";
import type { Db } from "./db.ts";
import { ClaimError } from "./working-errors.ts";

/** The project coordinator's own tool (src/team-coordination.ts), by name: its wake-up names it (src/team-wakes.ts). */
export const COORDINATE_TOOL = "team_coordinate";
/** The run leader's tool, which an arbiter rules with as well (src/team-autonomy-tools.ts): an arbiter's wake-up names it. */
export const TEAM_RUN_TOOL = "team_run";

export type ExecutionMode = "single" | "workstreams";
export interface ExecutionTarget {
  project: string;
  scope: string | null;
  run: string | null;
  designation: string | null;
  session: string | null;
  epoch: number;
}

export function executionPolicy(db: Db, project: string): { mode: ExecutionMode; revision: number } {
  // Historical upgrade fixtures can start a run before applying the new migrations.
  if (Number(db.prepare("PRAGMA user_version").get()?.user_version) < 46) return { mode: "single", revision: 0 };
  return (
    (db.prepare("SELECT mode,revision FROM team_execution WHERE project=?").get(project) as { mode: ExecutionMode; revision: number } | undefined) ?? {
      mode: "single",
      revision: 0,
    }
  );
}

export const executionMode = (db: Db, project: string) => executionPolicy(db, project).mode;

export function targetEpoch(db: Db, project: string, scope: string): number {
  return Number(db.prepare("SELECT max(seq) AS epoch FROM team_target_events WHERE project=? AND (scope IS NULL OR scope=?)").get(project, scope)?.epoch ?? 0);
}

export function requireTarget(db: Db, project: string, scope: string, epoch: unknown) {
  if (typeof epoch !== "number" || executionMode(db, project) !== "workstreams" || epoch !== targetEpoch(db, project, scope))
    throw new ClaimError("stale", "The workstream or its leader changed. Refresh Team and try again.");
}

export function participantRuns(db: Db, session: string): string[] {
  const run = db.prepare("SELECT run FROM team_membership WHERE session=?").get(session)?.run;
  return typeof run === "string" ? [run] : [];
}

export function participationEpoch(db: Db, session: string): number {
  return Number(db.prepare("SELECT epoch FROM team_membership WHERE session=?").get(session)?.epoch ?? 0);
}

export const participantRefusal = () =>
  new ClaimError(
    "participant-unavailable",
    "This session has work in another run or an unresolved handoff. Choose a different session or wait for that work to finish.",
  );

/** What storage says when a session that approved a workstream's plan would take another part in it, or the reverse. */
export const APART = "A coordinator that approved a workstream's plan takes no other part in that workstream.";

export function executionError(error: unknown) {
  if (error instanceof Error) {
    if (error.message === "Team worker still held.")
      return new ClaimError("worker-held", "Reconcile temporary workers in run history before changing execution mode.");
    if (error.message === "Team session unavailable.") return participantRefusal();
    if (error.message === "Team is still draining.")
      return new ClaimError("run-open", "Finish open runs, deliveries and turns before changing execution mode.");
    // Storage's bar between approving a workstream's plan and taking part in it (src/team-coordination-schema.ts).
    if (error.message.includes(APART)) return new ClaimError("apart", `${APART} Nothing changed.`);
  }
  return error;
}

export function assertParticipant(db: Db, run: string, session: string) {
  if (!db.prepare("SELECT 1 FROM team_runs WHERE id=? AND project IN (SELECT project FROM team_parallel)").get(run)) return;
  if (
    db.prepare("SELECT 1 FROM team_participants WHERE session=? AND run<>?").get(session, run) ||
    db.prepare("SELECT 1 FROM team_unavailable WHERE session=? AND origin IS NOT ?").get(session, run)
  )
    throw participantRefusal();
}

export async function promptActivity(integrations: Integrations, session: string, sentAt: number): Promise<"busy" | "idle" | "unknown"> {
  const split = session.indexOf(":");
  const integration = integrations.get(session.slice(0, split)),
    id = session.slice(split + 1);
  try {
    if (integration?.turnEvidence) {
      const evidence = await integration.turnEvidence(id, sentAt);
      if (evidence === "idle" || evidence === "gone") return "idle";
      if (evidence === "busy") return "busy";
    } else {
      const busy = await integration?.delivery?.turnActive?.(id);
      if (typeof busy === "boolean") return busy ? "busy" : "idle";
    }
  } catch {
    /* An unreadable client leaves an owner decision. */
  }
  return "unknown";
}

// Observation proves a prompt started. Only a fresh affirmative client reading
// can close the gap to a possibly delayed turn log. Never release a later handoff
// that appeared while the client was being read. Open records still hold separately.
export async function settleStarted(db: Db, integrations: Integrations): Promise<boolean> {
  const rows = db.prepare("SELECT id,session,sent_at FROM team_active_handoffs WHERE started=1").all() as { id: string; session: string; sent_at: number }[];
  const snapshot = Map.groupBy(rows, (r) => r.session);
  let changed = false;
  await Promise.all(
    Array.from(snapshot, async ([session, held]) => {
      const activity = await promptActivity(integrations, session, Math.max(...held.map((r) => r.sent_at)));
      const idle = activity === "idle",
        known = activity !== "unknown";
      for (const h of held) {
        if (!db.prepare("SELECT 1 FROM team_active_handoffs WHERE id=?").get(h.id)) continue;
        const result = idle
          ? db.prepare("DELETE FROM team_prompt_handoffs WHERE id=? AND started=1").run(h.id)
          : db.prepare("UPDATE team_prompt_handoffs SET uncertain=? WHERE id=? AND started=1 AND uncertain<>?").run(Number(!known), h.id, Number(!known));
        if (result.changes) changed = true;
      }
    }),
  );
  return changed;
}

// A folder hold in parallel mode spans the whole checkout and the interval between
// journal reservation and observation of the turn. Unverified roots serialize. Each
// placement is read afresh, so a display binding is never a delivery permission.
export type CheckoutReader = (folder: string) => { project: string; identity: string; root: string } | null;
export function checkoutHeld(db: Db, run: string, recipient: string, listed: string | null, verify?: CheckoutReader): boolean {
  const project = db.prepare("SELECT project FROM team_runs WHERE id=? AND project IN (SELECT project FROM team_parallel)").get(run)?.project;
  if (typeof project !== "string") return false;
  const occupied = db
    .prepare(`SELECT DISTINCT live.session, coalesce(t.folder,h.folder,l.folder,a.folder,s.cwd) folder
    FROM team_draining live LEFT JOIN team_membership m ON m.session=live.session
    LEFT JOIN turn_records a ON a.session=live.session AND a.ended_at IS NULL AND a.idle_at IS NULL
    LEFT JOIN team_turns t ON t.message=live.message AND t.run=live.origin
    LEFT JOIN team_prompt_handoffs h ON h.id=live.handoff
    LEFT JOIN team_unbound_places l ON l.message=live.message
    LEFT JOIN sessions s ON s.key=live.session
    LEFT JOIN team_runs r ON r.id=coalesce(live.origin,m.run,m.previous)
    WHERE live.session<>? AND coalesce(l.project,h.project,r.project)=? AND live.origin IS NOT ?`)
    .all(recipient, project, run);
  if (!occupied.length) return false;
  if (!listed || !verify) return true;
  const mine = verify(listed);
  if (!mine || mine.project !== project) return true;
  return occupied.some(({ folder }) => {
    const other = typeof folder === "string" ? verify(folder) : null;
    return !other || other.project !== project || other.identity === mine.identity || other.root === mine.root;
  });
}
