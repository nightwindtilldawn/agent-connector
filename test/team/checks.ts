import "./homes.ts";
import type { Script, TurnTrace } from "./agents.ts";
import type { Harness } from "./harness.ts";
import { onlooker } from "./scripts.ts";
import type { Finish, Team } from "./team.ts";

/** A trace as short lines: who, what woke it, each call and how it came out, how the turn ended. */
export const lines = (trace: readonly TurnTrace[]) =>
  trace.map((t) => `${t.session.split(":")[0]} [${t.woken.join(",")}] ${t.calls.map((c) => `${c.tool}=${c.outcome}`).join(" ")} -> ${t.ended ?? "gone"}`);

/** Each confirmed completion in the history: its task, and the kind of actor that decided it. */
export const CONFIRMATIONS = "SELECT task, json_extract(actor, '$.kind') AS actor FROM work_events WHERE action = 'proposal-close' AND outcome = 'confirmed'";

/** What a run left in the ledger, with nothing random in it: ids are left out, times are kept. */
export function digest(h: Harness) {
  const { db } = h.parts;
  const rows = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((r) => ({ ...r }));
  return {
    owner: h.owner.actions,
    turns: lines(h.agents.trace),
    events: rows("SELECT at, action, outcome, reason, task, revision, json_extract(actor, '$.kind') AS actor FROM work_events ORDER BY seq"),
    tasks: rows("SELECT id, revision, updated_at FROM work_tasks ORDER BY id"),
    changes: rows("SELECT session, turn_at, end_at, status, files FROM turn_changes ORDER BY id"),
    records: rows("SELECT session, started_at, ended_at, ended, changes FROM turn_records ORDER BY id"),
  };
}

/** A second worker, for a run that needs two. */
export const SECOND = "dddddddd-0000-4000-8000-000000000004";

/** The verdicts given in a run, in order, by the plan's own names. */
export const verdicts = (h: Harness) =>
  (h.parts.db.prepare("SELECT task, state FROM work_reviews ORDER BY verdict_at").all() as Array<{ task: string; state: string }>).map(
    (v) => `${v.task.split("-").at(-1)}:${v.state}`,
  );
/** Task b is sent back once in every rehearsal that doesn't say otherwise. */
export const VERDICTS = ["a:approved", "b:changes-requested", "b:approved", "c:approved"];

/** Who decided each completion, in order: the task, and the kind of actor. */
export const deciders = (f: Finish) => f.completions.map((c) => `${c.task.split("-").at(-1)}:${c.by}`);

/** The wake-ups the owner is shown for the project's latest run, as "reason+reason state", or the hold while one waits. */
export async function wakes(h: Harness, team: Team, session: string): Promise<string[]> {
  const [run] = await h.owner.runs(team.project);
  return (await h.owner.wakes(run.id)).filter((w) => w.recipient === session).map((w) => `${w.causes.map((c) => c.reason).join("+")} ${w.hold ?? w.state}`);
}

/** Runs `act` once, at the first call that matches. The answer says whether it ever ran. */
export function once(h: Harness, at: { session: string; turn?: number; made?: number; tool?: string }, act: () => void | Promise<void>): () => boolean {
  let ran = false;
  h.agents.faults.beforeCall = async (call) => {
    if (ran || call.session !== at.session) return;
    if ((at.turn ?? call.turn) !== call.turn || (at.made ?? call.made) !== call.made || (at.tool ?? call.tool) !== call.tool) return;
    ran = true;
    await act();
  };
  return () => ran;
}

/** A script that acts when the owner writes to it, and otherwise only looks. */
export const whenAsked =
  (script: Script): Script =>
  (turn) =>
    turn.arrivals.some((a) => a.via === "owner") ? script(turn) : onlooker(turn);
