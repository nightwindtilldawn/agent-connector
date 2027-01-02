// Going back to a checkpoint from before a handoff (ADR 0010, decision 12; docs/team-reassignment.md, "Going back to a
// checkpoint"). The checkpoint has the task with its first worker, who holds it. Since then its leader handed it on.
// The ledger that comes back is made as src/deployment makes it, from the checkpoint and the present one, and a real
// engine goes on from it.
import "./homes.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { copyLedger, KEPT, LEDGER } from "../../src/deployment/checkpoint.ts";
import { restoredLedger } from "../../src/deployment/plan.ts";
import { lateWrites } from "../../src/team-handoffs.ts";
import { type Harness, rehearse } from "./harness.ts";
import { directly, handed, nudge, play, qualified, request, stamping, stampsIn, taskOf, wait } from "./reassignment.ts";
import { onlooker } from "./scripts.ts";

const rows = (h: Harness, sql: string, ...args: string[]) =>
  h.parts.db
    .prepare(sql)
    .all(...args)
    .map((r) => ({ ...r }));
const receipts = (h: Harness) => rows(h, "SELECT * FROM team_handoffs ORDER BY events");

async function checkpoint(h: Harness): Promise<string> {
  const file = join(h.root, "checkpoint.db");
  await copyLedger(join(h.dataDir, LEDGER), file);
  return file;
}

/** Puts the checkpoint back while the engine is stopped, and starts it again. */
async function goBack(h: Harness, then: string) {
  await h.stop();
  const ledger = join(h.dataDir, LEDGER);
  const now = join(h.root, "now.db");
  await copyLedger(ledger, now);
  const work = join(h.root, "restores");
  mkdirSync(work);
  await restoredLedger(then, now, work, h.dataDir);
  for (const end of ["", "-wal", "-shm"]) rmSync(ledger + end, { force: true });
  rmSync(join(h.dataDir, KEPT), { force: true });
  renameSync(join(work, LEDGER), ledger);
  if (existsSync(join(work, KEPT))) renameSync(join(work, KEPT), join(h.dataDir, KEPT));
  await h.start();
}

for (const late of [false, true])
  test(`Reassignment, restored to before a handoff${late ? " that a former worker wrote over" : ""}: the first claim stays over, the receipt stays, and the task waits for the owner`, () =>
    rehearse(async (h) => {
      const team = await handed(h, late ? { worker: (stamps, refused) => stamping(stamps, refused, { rogue: true }) } : {});
      const x = await taskOf(h, team, "x");
      assert.deepEqual([x.claim?.session, x.claim?.state, x.reservedFor], [team.worker, "active", team.worker]);
      const then = await checkpoint(h);

      // Since then: the handoff, and the successor's claim and first part.
      const base = await request(h, team, "x", team.spare);
      const made = await directly(h, team.leader, base);
      assert.equal(made.how, "ok", JSON.stringify(made.result));
      await h.settle({ idleAdvances: 0 });
      play(h, team.spare, onlooker);
      if (late) {
        // The former worker writes its old copy over the successor's part, and that turn is measured.
        await nudge(h, team.worker);
        assert.deepEqual(
          stampsIn(h, x.task).map((s) => s.part),
          [0],
        );
      }
      play(h, team.worker, onlooker);
      const receipt = receipts(h);
      assert.equal(receipt.length, 1);
      const file = stampsIn(h, x.task);
      assert.equal(lateWrites(h.parts.db, x.task).writes.length, late ? 1 : 0, "a late write is known before going back");

      await goBack(h, then);
      // The receipt is there as it was, and the policy it counts against is over.
      assert.deepEqual(receipts(h), receipt);
      assert.deepEqual(rows(h, "SELECT revision, withdrawn_at IS NOT NULL AS over FROM team_autonomy WHERE run = ?", team.run.id), [{ revision: 1, over: 1 }]);
      assert.deepEqual(stampsIn(h, x.task), file, "a restoration touches no file");
      // The claim the checkpoint had active ended since, and it isn't active again.
      assert.deepEqual(rows(h, "SELECT state, reason FROM work_claims WHERE id = ?", x.claim?.id ?? ""), [{ state: "revoked", reason: "reassigned" }]);
      const active = () => rows(h, "SELECT session FROM work_claims WHERE task = ? AND state = 'active'", x.task);
      assert.deepEqual(active(), []);

      // Team goes on. Who does the task was decided for a ledger that isn't there any more: it waits for the owner.
      await h.owner.resumeAll();
      for (const session of [team.worker, team.spare]) play(h, session, stamping(team.stamps, team.refused));
      await wait(h, 12);
      const waits = await taskOf(h, team, "x");
      assert.deepEqual(
        [waits.status, waits.listed?.reason, waits.listed?.last, waits.can.includes("approve-task"), waits.reservedFor],
        ["open", "stalled", "task-edited", true, team.spare],
        JSON.stringify(waits),
      );
      // What the turns since were measured to change went back with the sessions' records: the look at completion knows
      // of no late write any more, which is why the owner's approval of the task is where the files are looked at.
      assert.equal(lateWrites(h.parts.db, x.task).writes.length, 0);
      assert.deepEqual(active(), [], "nobody is offered it before the owner approves it");
      assert.deepEqual(stampsIn(h, x.task), file, "and nobody writes to it");

      // The same request again: answered by its receipt, and nothing is handed over a second time. A new one is refused.
      const again = await directly(h, team.leader, base);
      assert.deepEqual([again.how, again.result.repeated, again.result.handoff], ["ok", true, receipt[0].id], JSON.stringify(again.result));
      assert.notEqual((await directly(h, team.leader, { ...base, request: "r-new", to: team.other })).how, "ok");
      assert.deepEqual(receipts(h), receipt);
    }, qualified()));
