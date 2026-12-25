// With Team off, no Team table is written for the project (docs/adr/0007, "Off"): by no path, the ledger's triggers
// included. A run is left with something of every kind standing, Team is switched off, and every ordinary act is
// played. After the pass that closes the run, no row of a `team_*` table is gained or changed.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { engine, LEAD, OTHER, REVIEWER2, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";

const MINUTE = 60_000;

/** Every row of every Team table, by table. */
function teamRows(s: Setup): Map<string, string> {
  const tables = s.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'team\\_%' ESCAPE '\\' ORDER BY name").all() as Array<{
    name: string;
  }>;
  return new Map(tables.map(({ name }) => [name, JSON.stringify(s.db.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all())]));
}

test("with Team switched off after a run, no ordinary act writes a Team table: messages, replies, claims, reports, reviews, edits, turns, passes or a restart", async () => {
  const s = await engine();
  try {
    // A blocker that is current, an offer nobody took, a proposal under review, and a wake-up nobody answered.
    const { run, ids } = await s.planned([task("one"), task("two", { agent: WORKER2, reviewer: REVIEWER2 }), task("three", { agent: OTHER })]);
    await s.quiet();
    const blocked = await s.accept(ids.one!, WORKER);
    await s.turn(WORKER, (session) => s.call(session, "report_progress", { claim: blocked, progress: "blocked", blocker: "There is no key." }));
    const proposal = await s.complete(ids.two!, await s.accept(ids.two!, WORKER2), WORKER2);
    const review = await s.take(proposal, REVIEWER2);
    await s.timers();
    s.pass(2 * MINUTE);
    await s.timers();
    const rows = (sql: string) => Number(s.db.prepare(`SELECT count(*) AS n FROM ${sql}`).get()!.n);
    assert.deepEqual(
      [
        rows("team_blockers WHERE state = 'current'"),
        rows("work_offers WHERE state = 'pending'"),
        rows("work_proposals WHERE state = 'pending'"),
        rows("work_reviews WHERE state = 'active'"),
        rows("team_wakes WHERE state IN ('sent', 'sending', 'uncertain')") > 0,
      ],
      [1, 1, 1, 1, true],
    );

    // An answer of the owner's that its client started on, and two that are on their way: a message its client
    // hasn't taken, and a reply.
    await s.writes(WORKER, "Take the key from the vault.");
    s.during.queued = true;
    const { id: message } = await s.writes(WORKER);
    const { id: reply } = await s.say("owner", WORKER);
    s.during.queued = false;
    // And three replies that are still on their way: their channel hasn't answered the engine.
    const flying: Array<{ answer: (took: "taken" | "closed") => void; sent: Promise<{ id: string } | { error: string }> }> = [];
    for (let i = 0; i < 3; i++) {
      let answer!: (took: "taken" | "closed") => void;
      const reached = new Promise<void>((there) => {
        s.during.reply = () => {
          s.during.reply = undefined;
          there();
          return new Promise((resolve) => (answer = resolve));
        };
      });
      const sent = s.integrations.get("test")!.replies!.send("worker", "Go on.") as Promise<{ id: string } | { error: string }>;
      await reached;
      flying.push({ answer, sent });
    }
    assert.deepEqual(
      [
        rows("team_blockers_facts WHERE kind = 'answer' AND state = 'stands'"),
        rows("team_blockers_facts WHERE state = 'sent'"),
        rows("team_blockers_facts WHERE follow = 1"),
      ],
      [1, 4, 4],
    );

    s.workClaims.setSettings(s.project, { mode: "ask", team: "off" });
    // The engine's own closing pass, once.
    await s.timers();
    assert.equal(s.teamRuns.run(run)?.state, "ended");
    let before = teamRows(s);
    const [wakes, texts] = [s.teamWakes.list(), rows("team_plan_texts")];
    const wrote: string[] = [];
    const act = async (what: string, does: () => Promise<unknown> | unknown) => {
      await does();
      await s.workClaims.teamSettled();
      const now = teamRows(s);
      for (const [table, was] of before) if (now.get(table) !== was) wrote.push(`${what}: ${table}`);
      before = now;
    };
    await act("another pass", () => s.timers());
    for (const [i, outcome] of (["started", "not taken", "refused"] as const).entries())
      await act(`a reply that was on its way, ${outcome}`, async () => {
        flying[i]!.answer(outcome === "not taken" ? "closed" : "taken");
        const went = await flying[i]!.sent;
        if ("id" in went && outcome !== "not taken") s.replied.set(went.id, outcome);
        await s.timers();
        s.workClaims.sweep();
      });
    await act("a reply from before that is refused", async () => {
      s.replied.set(reply, "refused");
      await s.timers();
    });
    await act("a message from before that never arrived", async () => {
      s.shows.set(WORKER, { failed: "Its client refused it." });
      await s.timers();
      assert.equal(s.messenger.journal.get(message!)!.state, "failed");
      s.shows.delete(WORKER);
    });
    for (let i = 0; i < 2; i++) await act("the owner's message", () => s.writes(WORKER));
    await act("the owner's reply", () => s.say("owner", WORKER));
    await act("an agent's message", () => s.say(LEAD, WORKER));
    await act("a pass after the messages", () => s.timers());
    await act("a claim", () => s.call(OTHER, "claim_task", { task: ids.three }));
    await act("a report", () => s.call(WORKER, "report_progress", { claim: blocked, progress: "blocked", blocker: "The door is shut." }));
    await act("a report of work", () => s.call(WORKER, "report_progress", { claim: blocked, progress: "in_progress" }));
    await act("a verdict", () => s.call(REVIEWER2, "review_task", { review, verdict: "approved", findings: [], summary: "Looked." }));
    await act("an edit", () => {
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(ids.three!)!;
      s.workingState.update({ ...input, objective: "Do it another way." }, revision);
    });
    await act("a turn", () => s.turn(WORKER, s.read));
    await act("a turn of the leader", () => s.turn(LEAD, s.read));
    await act("a pass", () => s.timers());
    await act("the housekeeping pass", () => s.tick());
    await act("an hour", async () => {
      s.pass(60 * MINUTE);
      await s.timers();
    });
    await act("a restart", () => s.restart());
    await act("a pass after the restart", () => s.timers());
    await act("another hour", async () => {
      s.pass(60 * MINUTE);
      await s.timers();
    });
    const written = rows("team_blockers_written");
    await act("the journal's retention", () => s.messenger.retain(Date.now() + 1000 * 86_400_000));
    // Three things are still closed, each once, and none adds a row. A wake-up that was out when the run ended is
    // settled when its time is over: a session has one out at most, over all projects, so one left open would keep it
    // from every other run. A text that is no longer the plan's is no longer marked as an agent's. And a message that
    // the journal no longer keeps takes the note of where it stood in the ledger's order with it.
    assert.deepEqual([...new Set(wrote)], ["an edit: team_plan_texts", "an hour: team_wakes", "the journal's retention: team_blockers_written"]);
    assert.ok(written > 0 && rows("team_blockers_written") < written);
    assert.deepEqual(
      [rows("team_wakes") === wakes.length, rows("team_wakes WHERE state IN ('sent', 'sending', 'uncertain', 'waiting')"), rows("team_plan_texts") < texts],
      [true, 0, true],
    );
  } finally {
    await s.close();
  }
});
