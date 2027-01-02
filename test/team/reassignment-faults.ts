// Fault injection at each step of a handoff (docs/team-reassignment.md; ADR 0011, decision 5): one rehearsal for each
// step and each fault, by name, the same every time. A real engine, real turns, real files.
//
// The steps. Six are the engine's own (HANDOFF_STEPS): `asked` and `looked` come before its one write, `released`,
// `named` and `recorded` are inside it, `committed` is right after it. Three more follow in the successor's hands:
// `offered` (its wake-up is being handed over), `claiming` (it is about to take the task) and `working` (it is about to
// report its first work).
//
// The faults. `restart`: the engine stops at the step and is started again. `former-reconnects`: the former worker's
// client, closed until then, is there again at the step and goes on with what it held. `successor-drops`: the
// successor's client is gone at the step, and comes back later. `leader-failover`: the leader's client is gone at the
// step, and the session the owner listed takes the run. `withdrawn`, `paused`, `paused-all`, `limit`: the owner
// withdraws the policy, pauses the run, pauses everything, or the run's turns are used up, at the step. `expired`: the
// policy's time passes at the step.
//
// Inside the write nothing can wait, and no other writer gets in: there the engine can stop, a client can open or
// close, and time can pass. The owner's own acts are requests to the same engine and are served before or after it.
//
// After the fault, what it broke is put right as the owner or the session would (the engine started, the client
// opened, the policy written again, the run resumed, the limit raised), and the leader asks again with the same
// request. Then, whatever the step and the fault: there is exactly one handoff, the task was never held by two
// sessions and never left without a session, every line in its file was written under the claim that held it at that
// moment, every line that was written is still there, no part was done twice, the task is done once or visibly waits
// for the owner, and nothing moved the run's limit or the policy's time. That these checks see what they are for has
// tests of its own (reassignment-checks.test.ts).
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamTaskView } from "../../src/api-types.ts";
import { HANDOFF_STEPS, HANDOFF_WRITE_STEPS, type HandoffStep } from "../../src/team-handoffs.ts";
import { AgentGone } from "./agents.ts";
import { type Harness, rehearse } from "./harness.ts";
import {
  counts,
  directly,
  EngineStops,
  handed,
  type Handed,
  leading,
  ledger,
  moved,
  play,
  type Probes,
  probes,
  qualified,
  request,
  stamping,
  taskOf,
  wrong,
} from "./reassignment.ts";
import { onlooker } from "./scripts.ts";
import { night } from "./streams.ts";

export const LATER_STEPS = ["offered", "claiming", "working"] as const;
export type Step = HandoffStep | (typeof LATER_STEPS)[number];
export const STEPS: readonly Step[] = [...HANDOFF_STEPS, ...LATER_STEPS];
export const FAULTS = ["restart", "former-reconnects", "successor-drops", "leader-failover", "withdrawn", "paused", "paused-all", "limit", "expired"] as const;
export type Fault = (typeof FAULTS)[number];

const inWrite = (step: Step) => (HANDOFF_WRITE_STEPS as readonly string[]).includes(step);
const before = (step: Step) => step === "asked" || step === "looked";
const engines = (step: Step): step is HandoffStep => (HANDOFF_STEPS as readonly string[]).includes(step);
/** The owner's acts are no part of a write: they come before it or after it. */
export const happens = (step: Step, fault: Fault) => !(inWrite(step) && ["withdrawn", "paused", "paused-all", "limit"].includes(fault));

/**
 * What the leader's first request is answered, and whether the handoff is on record right after it. `stopped`: nobody
 * was answered, because the engine or the leader was gone.
 */
export function expected(step: Step, fault: Fault): { first: string; made: boolean } {
  const made = { first: "ok", made: true };
  if (!engines(step)) return made;
  switch (fault) {
    case "restart":
      return { first: "stopped", made: step === "committed" };
    case "former-reconnects":
      return made;
    case "successor-drops":
      return before(step) ? { first: "not-eligible", made: false } : made;
    case "leader-failover":
      // Gone before its request reached the engine: nobody asked. From then on the engine had the request.
      return step === "asked" ? { first: "stopped", made: false } : made;
    case "withdrawn":
    case "paused":
    case "paused-all":
      return before(step) ? { first: "not-allowed", made: false } : made;
    case "limit":
      return before(step) ? { first: "turn-limit", made: false } : made;
    case "expired":
      // The time is read once more after everything else the write did: a policy that ran out in it allows nothing,
      // and the write is undone. Once the handoff is recorded, it was made in its time.
      return before(step) || step === "released" || step === "named" ? { first: "not-allowed", made: false } : made;
  }
}

const POLICY_MINUTES = 30;
const count = (h: Harness, sql: string, ...args: string[]) => Number((h.parts.db.prepare(sql).get(...args) as { n: number }).n);

/**
 * What is wrong with a task that isn't done when the waiting is over, or null: it is done, or a turn was cut off and it
 * waits for the owner for that one reason, held by the session it names. An open task that names no reason is one that
 * nobody will look at.
 */
export function unfinished(end: Pick<TeamTaskView, "status" | "needsOwner" | "claim" | "reservedFor">, cut: boolean): string | null {
  if (end.status === "done") return null;
  if (!end.needsOwner.length) return "it is open and names no reason for the owner";
  if (!cut) return "it isn't done, and no turn was cut off";
  if (end.needsOwner.join() !== "unassessed") return `it waits for the owner for ${end.needsOwner.join(", ")}`;
  return end.claim?.session === end.reservedFor && end.claim?.state === "active" ? null : "the session it names doesn't hold it";
}

/** What a test of the checks themselves does to the files: right after the fault, or once it was put right. */
export interface Planted {
  afterFault?: (h: Harness, task: string) => void;
  afterRecovery?: (h: Harness, task: string) => void;
}

export async function scenario(h: Harness, p: Probes, step: Step, fault: Fault, planted: Planted = {}) {
  const team: Handed = await handed(h, { standby: true, policy: { minutes: fault === "expired" ? POLICY_MINUTES : 600 } });
  const { spare, worker, run } = team;
  // The worker holds the task with its first part written, and does nothing more: the reason its leader moves the task.
  play(h, worker, onlooker);
  if (fault === "former-reconnects") h.agents.close(worker);
  const x = await taskOf(h, team, "x");
  const base = await request(h, team, "x", spare);
  const numbers = counts(h, run.id);
  // What the ledger says of the task, to hold that a handoff that wasn't made changed none of it. Read again after an
  // act of the owner's, which is in the run's own history.
  let as = ledger(h);
  const changed = { limit: false, policy: false };
  let fired = false;
  const running = () => h.parts.teamRuns.run(run.id)?.state === "running";

  /** The fault, where it can wait for something. */
  const strike = async () => {
    fired = true;
    if (fault === "restart") {
      if (engines(step)) throw new EngineStops(step);
      // In the successor's hands: the engine is gone under it, and is there again.
      await h.stop();
      if (step !== "offered") await h.start();
    } else if (fault === "former-reconnects") {
      // It is there again and goes on with what it held, as a client that reconnects does.
      play(h, worker, stamping(team.stamps, team.refused));
      h.agents.reopen(worker);
      await h.owner.say(worker, "Go on.");
      if (before(step)) {
        // Before the write it has a whole turn, with its claim its own: it writes its next part, and the engine reads that.
        await h.agents.run({ turns: 1 });
        await h.tick();
      }
    } else if (fault === "successor-drops") {
      h.agents.close(spare);
      if (step === "claiming" || step === "working") throw new AgentGone();
    } else if (fault === "leader-failover") {
      h.agents.close(team.leader);
      if (step === "asked") throw new EngineStops("the leader's own call");
    } else if (fault === "withdrawn") {
      await h.owner.withdrawAutonomy(run.id, 1);
      changed.policy = true;
    } else if (fault === "paused") await h.owner.pauseRun(run.id);
    else if (fault === "paused-all") await h.owner.pauseAll();
    else if (fault === "limit") {
      await h.owner.limitRun(run.id, counts(h, run.id).turnsUsed);
      changed.limit = true;
    } else if (fault === "expired") h.advance((POLICY_MINUTES + 1) * 60_000);
    if (fault === "paused" || fault === "paused-all" || fault === "limit") as = ledger(h);
  };
  /** The same inside the write, where nothing can wait: the engine stops, a client opens or closes, time passes. */
  const strikeNow = () => {
    fired = true;
    if (fault === "restart") throw new EngineStops(step);
    if (fault === "former-reconnects") {
      play(h, worker, stamping(team.stamps, team.refused));
      h.agents.reopen(worker);
    } else if (fault === "successor-drops") h.agents.close(spare);
    else if (fault === "leader-failover") h.agents.close(team.leader);
    else if (fault === "expired") h.advance((POLICY_MINUTES + 1) * 60_000);
  };

  if (engines(step)) p.at = (at) => (at !== step || fired ? undefined : inWrite(step) ? strikeNow() : strike());
  else if (step === "offered")
    h.agents.faults.onDispatch = async (session) => {
      if (session === spare && !fired) await strike();
      return "take" as const;
    };
  else
    h.agents.faults.beforeCall = async (call) => {
      if (call.session === spare && !fired && call.tool === (step === "claiming" ? "claim_task" : "report_progress")) await strike();
    };

  // ---- the request, with the fault at its step ----
  const want = expected(step, fault);
  const first = await directly(h, team.leader, base);
  assert.equal(first.how, want.first, `the first request: ${JSON.stringify(first.result)}`);
  if (engines(step)) assert.equal(fired, true, `the handoff reached ${step}`);
  if (fault === "restart" && engines(step)) {
    await h.stop();
    await h.start();
  }
  planted.afterFault?.(h, x.task);
  const rows = () => count(h, "SELECT count(*) AS n FROM team_handoffs");
  /** How often the engine itself named another worker for the task: its own act, recorded as one. */
  const replacements = () => count(h, "SELECT count(*) AS n FROM team_autonomy_acts WHERE run = ? AND task = ? AND kind = 'replace-worker'", run.id, x.task);
  assert.equal(rows(), want.made ? 1 : 0, "whether the handoff is on record");
  // Undone or never begun, the ledger is as it was: the claim, the task's names, the offers, the histories.
  if (!want.made && fault !== "former-reconnects") assert.equal(ledger(h), as, "a handoff that wasn't made changed nothing");
  if (fault === "former-reconnects" && inWrite(step)) await h.owner.say(worker, "Go on.");

  // ---- what follows by itself, with the fault still there ----
  await night(h, 3);
  if (!engines(step)) assert.equal(fired, true, `the handoff reached ${step}`);
  assert.deepEqual(wrong(h, team.stamps), [], "while the fault lasts");
  const meanwhile = await taskOf(h, team, "x");
  const made = rows() === 1;
  // One accountable session, or a visibly pending handoff: the former worker with its claim, or the successor named
  // with its claim, its offer, or the reason the owner's page gives for what it waits for.
  if (!made) assert.deepEqual([meanwhile.reservedFor, meanwhile.claim?.session, meanwhile.claim?.state], [worker, worker, "active"]);
  else {
    // A successor that is gone before it took the task is a named worker that is gone: the engine's own replacement
    // (docs/team-autonomy.md) names the next session of the owner's list, under the same policy, as one of its acts.
    const replaced = replacements();
    const holds = meanwhile.claim?.state === "active" ? meanwhile.claim.session : null;
    if (fault === "successor-drops" && replaced) assert.deepEqual([meanwhile.reservedFor, holds ?? team.other, replaced], [team.other, team.other, 1]);
    else assert.deepEqual([meanwhile.reservedFor, holds ?? spare, replaced], [spare, spare, 0]);
    const [pending] = h.parts.teamHandoffs.of(run.id);
    assert.ok(
      pending.state !== "pending" ||
        meanwhile.status === "done" ||
        meanwhile.offer !== null ||
        meanwhile.waits !== null ||
        meanwhile.listed !== null ||
        meanwhile.queued,
      `a pending handoff shows why it waits: ${JSON.stringify([pending, meanwhile.phase])}`,
    );
  }

  // ---- put right, as the owner or the session would ----
  const policy = { minutes: 600, workers: [spare, team.other], reassignments: 2, standby: [team.standby], graceMinutes: 1 };
  if (fault === "former-reconnects") play(h, worker, onlooker);
  if (fault === "successor-drops") {
    h.agents.reopen(spare);
    await h.owner.say(spare, "Go on.");
  }
  if (fault === "leader-failover") {
    // The engine hands the run on once something waits for its leader. With nothing to ask it, the run goes on without
    // it, and may end so. A leader nothing waited for comes back as it left.
    await night(h, 4, async () => leading(h, team).session === team.standby || !running());
    if (running() && leading(h, team).session !== team.standby) h.agents.reopen(team.leader);
  }
  // A handoff made in its time stands when its policy is withdrawn or runs out: the successor may have finished the
  // task, and with it the run, by now. A run that is over takes no policy.
  if ((fault === "withdrawn" || fault === "expired") && running()) {
    await h.owner.setAutonomy(run.id, 1, policy);
    changed.policy = true;
  }
  if (fault === "paused") await h.owner.resumeRun(run.id);
  if (fault === "paused-all") await h.owner.resumeAll();
  if (fault === "limit") await h.owner.limitRun(run.id, numbers.turnLimit);

  // ---- the same request again: answered by what was recorded, or made now, and never twice ----
  const leads = leading(h, team);
  const again = await directly(h, leads.session, { ...base, designation: leads.designation });
  if (running()) {
    assert.equal(again.how, "ok", `the same request again: ${JSON.stringify(again.result)}`);
    assert.equal(again.result.repeated === true, made, "a handoff that was made is answered, not made again");
  } else {
    // The successor finished the task, and with it the run, before its leader asked again: nobody leads a run that is over.
    assert.deepEqual([again.how, made, (await taskOf(h, team, "x")).status], ["not-leading", true, "done"], JSON.stringify(again.result));
  }
  assert.equal(rows(), 1);
  planted.afterRecovery?.(h, x.task);

  await night(h, 25, async () => {
    const now = await taskOf(h, team, "x");
    return now.status === "done" || now.needsOwner.length > 0;
  });
  const end = await taskOf(h, team, "x");
  // A turn that was cut off can't be measured, and then the task waits for the owner with what was found, as any
  // task does (docs/team.md). Otherwise it is done, by the rule.
  const cut = (fault === "restart" || fault === "successor-drops") && (step === "claiming" || step === "working");
  const holder = end.reservedFor;
  const replaced = replacements();
  assert.ok(
    holder === spare || (holder === team.other && fault === "successor-drops" && replaced === 1),
    `the task names ${holder} after ${replaced} replacements`,
  );
  assert.equal(unfinished(end, cut), null, JSON.stringify([end.needsOwner, end.listed, end.claim, end.waits]));
  assert.deepEqual(wrong(h, team.stamps), []);
  // The engine's own acts on the task are its replacement of a successor that was gone, and nothing else.
  assert.equal(counts(h, run.id).acts - numbers.acts, replaced, "no act of the engine's own beside a replacement");
  assert.deepEqual(moved({ ...numbers, acts: numbers.acts + replaced }, counts(h, run.id), changed), []);
  // Nothing was done twice: one handoff, one change of worker for it, one claim of the session that has the task, the
  // former worker's one claim, and no late line of its own.
  assert.equal(count(h, "SELECT count(*) AS n FROM team_run_events WHERE run = ? AND action = 'set-agent'", run.id), 1 + replaced);
  assert.equal(count(h, "SELECT count(*) AS n FROM work_claims WHERE task = ? AND session = ?", x.task, holder ?? ""), 1);
  assert.equal(count(h, "SELECT count(*) AS n FROM work_claims WHERE task = ? AND session = ?", x.task, worker), 1);
  assert.equal(
    count(h, "SELECT count(*) AS n FROM work_events WHERE task = ? AND action = 'proposal-close' AND outcome = 'confirmed'", x.task),
    end.status === "done" ? 1 : 0,
  );
}

/** One rehearsal for each fault at these steps. */
export function faultTests(steps: readonly Step[], faults: readonly Fault[] = FAULTS) {
  for (const step of steps)
    for (const fault of faults) {
      if (!happens(step, fault)) continue;
      test(`Reassignment, ${fault} at ${step}: one handoff, one holder at a time, and nothing done twice`, () => {
        const p = probes();
        return rehearse((h) => scenario(h, p, step, fault), qualified(p));
      });
    }
}
