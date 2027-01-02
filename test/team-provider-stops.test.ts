// A session its provider stopped (src/team-provider-stops.ts; docs/team.md, "When a provider stops a session"), on the
// engine as it is composed: a usage limit or a provider's error is no work left undone. Its session is asked again
// later, by the engine alone and after a restart as well, and is replaced only where the owner's policy says so. Also
// what is done about a leader that leaves a blocked worker waiting, and a session that went away with a message that
// may have reached it. Nothing but the engine's own deliveries starts a turn here.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { TEAM_DEFAULTS } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { ruleOf } from "../src/deployment/reconcile.ts";
import { PROVIDER_TRIES, providerStop, usageSpent } from "../src/team-provider-stops.ts";
import { engine, type EngineOptions, LEAD, OTHER, PEER, REVIEWER, REVIEWER2, type Setup, task, type Turn, WORKER, WORKER2 } from "./team-engine.ts";

const MINUTE = 60_000;

async function within(opts: EngineOptions, run: (s: Setup) => Promise<void>) {
  const s = await engine({ quickLooks: true, ...opts });
  try {
    await run(s);
  } finally {
    await s.close();
  }
}

/** A worker that does all it is asked for, a reviewer that approves, and a leader that reads. */
const roles = (s: Setup, worker = WORKER): Record<string, Turn> => ({
  [LEAD]: s.read,
  async [worker](session) {
    const { tasks } = await s.read(session);
    for (const t of tasks as any[]) {
      if (t.offer) await s.accept(t.id, session);
      const mine = (await s.read(session)).tasks.find((x: any) => x.id === t.id)?.claim;
      if (mine?.id && !mine.proposal) await s.complete(t.id, mine.id, session);
    }
  },
  async [REVIEWER](session) {
    for (const t of (await s.read(session)).tasks as any[])
      if (t.review && !t.review.myVerdict) await s.approve(await s.take(t.review.proposal.id, session), session);
  },
});
const allow = (s: Setup, run: string, more: Record<string, unknown> = {}) =>
  void s.teamAutonomy.owner({
    action: "set",
    run,
    revision: s.teamAutonomy.view(run).policy?.revision ?? 0,
    standing: false,
    minutes: 1200,
    graceMinutes: 10,
    ...more,
  });
/** Every client reported the tools that leading takes. No relay runs here, and the rehearsal tests such reports (test/team/succession.test.ts). */
const toolsKnown = (s: Setup) => Object.assign(s.teamLeadership, { listedBy: () => ({ id: "tools", state: "met", says: "" }) });
const acts = (s: Setup, run: string) => s.teamAutonomy.view(run).acts.map((a) => a.kind);
const waitOf = (s: Setup, session: string) => s.teamWakes.list().find((w) => w.recipient === session && w.state === "waiting");
/** So many passes of the engine's timers, a minute apart. What is delivered meanwhile stays with its client. */
const passes = async (s: Setup, minutes: number) => {
  for (let i = 0; i < minutes; i++) {
    await s.timers();
    s.pass(MINUTE);
  }
  await s.timers();
};
/**
 * A turn of the session with its next delivery, ended as `endings` says: how many minutes after its last turn that came,
 * or after now where it had none. Null: none came in `most` minutes.
 */
const nextTurn = async (s: Setup, session: string, does: Turn = s.read, most = 400) => {
  const { last } = s.db.prepare("SELECT max(ended_at) AS last FROM turn_records WHERE session = ?").get(session) as { last: number | null };
  const since = last ?? Date.now();
  for (let minutes = 0; minutes <= most; minutes++) {
    await s.timers();
    if (s.waiting.some((w) => w.to === session)) {
      const after = Math.round((Date.now() - since) / MINUTE);
      await s.turn(session, does);
      return after;
    }
    s.pass(MINUTE);
  }
  return null;
};

/**
 * A run with its approved plan, whose leader took what it was sent for the plan: a message its client still holds would
 * keep the others of the folder waiting for a turn that no test begins.
 */
const begun = async (s: Setup) => {
  const planned = await s.planned([task("one")]);
  await nextTurn(s, LEAD);
  return planned;
};

test("the time until a stopped session is asked again grows with each such turn in a row, and begins again once a turn ended by itself", () => {
  const db = openDb(":memory:");
  try {
    let at = 1_800_000_000_000;
    const turn = (ended: string | null, session = "a:one", late = 0) => {
      at += MINUTE;
      db.prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, late) VALUES (?, ?, ?, ?, ?, ?)").run(
        session,
        at - 1000,
        ended && at,
        ended,
        ended && "log",
        late,
      );
    };
    const wait = (resets?: (agent: string) => number | null) => {
      const stop = providerStop(db, "a:one", at, resets);
      return stop && [stop.why, stop.turns, stop.wait / MINUTE];
    };
    assert.equal(wait(), null, "nothing is known of it");
    turn("finished");
    assert.equal(wait(), null);
    const grown: unknown[] = [];
    for (let i = 0; i < PROVIDER_TRIES + 2; i++) {
      turn("usage-limit");
      grown.push(wait());
    }
    assert.deepEqual(
      grown.slice(0, 6).map((g) => (g as unknown[])[2]),
      [5, 10, 20, 40, 60, 60],
    );
    assert.deepEqual(grown.at(-1), ["usage-limit", PROVIDER_TRIES, 60], "no more than so many are counted");
    // A known reset is what it is asked after, but never more than six hours on: it may be another account's.
    assert.deepEqual(
      wait(() => at + 90 * MINUTE),
      ["usage-limit", PROVIDER_TRIES, 91],
    );
    assert.deepEqual(
      wait(() => at + 5 * 24 * 60 * MINUTE),
      ["usage-limit", PROVIDER_TRIES, 360],
    );
    assert.deepEqual(
      wait(() => at - 1),
      ["usage-limit", PROVIDER_TRIES, 60],
      "one from before the stop says nothing",
    );
    // Once it has come it is still what this stop is waited for.
    const then = providerStop(db, "a:one", at + 11 * MINUTE, () => at + 10 * MINUTE);
    assert.equal(then?.wait, 11 * MINUTE);
    // Once one ended by itself, or was cut off, its provider is no reason any more.
    for (const other of ["finished", "interrupted", "unknown"]) {
      turn(other);
      assert.equal(wait(), null, other);
      turn("error");
      assert.deepEqual(wait(), ["provider-error", 1, 1]);
      // A reset is about a limit, never about an error.
      assert.deepEqual(
        wait(() => at + 90 * MINUTE),
        ["provider-error", 1, 1],
      );
    }
    // The last says which it is. One of a late copy of the log, and one still open, say nothing.
    const mixed = () => providerStop(db, "a:one", at)?.mixed;
    assert.equal(mixed(), false);
    turn("usage-limit");
    assert.deepEqual(wait(), ["usage-limit", 2, 10]);
    assert.equal(mixed(), true);
    turn("finished", "a:one", 1);
    turn(null);
    assert.deepEqual(wait(), ["usage-limit", 2, 10]);

    // What one session met is known of its agent's others, until any of them ends a turn by itself or hours have gone by.
    assert.deepEqual([usageSpent(db, "a", at), usageSpent(db, "b", at), usageSpent(db, "", at)], [true, false, false]);
    assert.equal(usageSpent(db, "a", at + 7 * 60 * MINUTE), false);
    turn("error", "a:two");
    assert.equal(usageSpent(db, "a", at), true, "an error says nothing of the limit");
    turn("finished", "a:two");
    assert.equal(usageSpent(db, "a", at), false);
  } finally {
    db.close();
  }
});

for (const ended of ["usage-limit", "error"] as const)
  test(`a worker whose turns end at ${ended === "error" ? "a provider's error" : "a usage limit"} is asked again later and is listed for nobody; once it can work, it goes on by itself`, () =>
    within({}, async (s) => {
      const { run, ids } = await begun(s);
      s.endings.set(WORKER, ended);
      const gaps: Array<number | null> = [];
      for (let i = 0; i < 5; i++) {
        gaps.push(await nextTurn(s, WORKER));
        // For the first minute it waits as whatever a turn left does. After that it is said what for, and until when.
        if (i === 0) continue;
        await passes(s, 1);
        const wake = waitOf(s, WORKER);
        assert.equal(wake?.hold, ended === "error" ? "provider-error" : "usage-limit");
        assert.ok((wake.askAgainAt ?? 0) > Date.now());
      }
      // At the first delivery nothing was known. After that each wait is longer than the one before, up to an hour.
      const expected = ended === "error" ? [1, 2, 4, 8] : [5, 10, 20, 40];
      assert.deepEqual(
        gaps.slice(1).map((g, i) => Math.abs(g! - expected[i]!) <= 1),
        [true, true, true, true],
        JSON.stringify(gaps),
      );
      assert.deepEqual([s.workClaims.runTasks(run)[0]!.listed, s.causes("task-stalled")], [null, []], "nobody is told of a stall");

      // Its provider lets it work again: nobody has to do anything.
      s.endings.delete(WORKER);
      await s.play(roles(s));
      s.pass(61 * MINUTE);
      await s.play(roles(s));
      assert.deepEqual([s.workingState.task(ids.one!)!.status, s.teamRuns.run(run)!.state], ["done", "ended"]);
    }));

test("a restart changes nothing of when a stopped session is asked again", () =>
  within({}, async (s) => {
    await begun(s);
    s.endings.set(WORKER, "usage-limit");
    for (let i = 0; i < 3; i++) await nextTurn(s, WORKER);
    await passes(s, 1);
    const before = waitOf(s, WORKER)!;
    assert.equal(before.hold, "usage-limit");
    s.pass(12 * MINUTE);
    await s.restart();
    await s.timers();
    assert.deepEqual([waitOf(s, WORKER)!.hold, waitOf(s, WORKER)!.askAgainAt], ["usage-limit", before.askAgainAt]);
    assert.equal(s.waiting.length, 0);
    const after = await nextTurn(s, WORKER);
    assert.ok(after! >= 20 && after! <= 21, `asked ${after} minutes after its last turn`);
  }));

test("a known reset is waited for, and a limit that outlasts every try is listed as any other stall", () =>
  within({ usage: () => [{ label: "5h", usedPercent: 100, resetAt }] }, async (s) => {
    const { run } = await begun(s);
    s.endings.set(WORKER, "usage-limit");
    resetAt = Date.now() + 3 * 60 * MINUTE;
    await nextTurn(s, WORKER);
    const first = await nextTurn(s, WORKER);
    assert.ok(first! > 170 && first! <= 182, `after the reset: ${first} minutes`);
    // Nobody knows one from now on. Each further try comes an hour after the last at the most, then no more come.
    resetAt = null;
    for (let i = 2; i < PROVIDER_TRIES; i++) assert.ok((await nextTurn(s, WORKER))! <= 61, `try ${i + 1}`);
    await s.timers();
    assert.deepEqual([s.workClaims.runTasks(run)[0]!.listed?.reason, s.workClaims.runTasks(run)[0]!.listed?.last], ["stalled", "task-offered"]);
    assert.equal(s.causes("task-stalled").length, 1, "the leader hears of it once");
    assert.equal(await nextTurn(s, WORKER, s.read, 300), null);
  }));
let resetAt: number | null = null;

// Found by the second independent review of 2 January 2027: after the last try, checks that still ran had a wait noted
// for the worker, and the end of that wait bought one try more, without end.
test("a worker stopped as often as it is asked again is listed also while its branch's checks still run", () =>
  within({}, async (s) => {
    const { run, ids } = await begun(s);
    // It holds the task, so that it is asked for its work, which may wait for checks.
    await nextTurn(s, WORKER, async (session) => void (await s.accept(ids.one!, session)));
    let asked = 0;
    // A check of its branch runs all the while, as development coordination would say it (host.waitsOnChecks).
    const host = (s.workClaims as unknown as { teamHost: { waitsOnChecks: () => boolean } }).teamHost;
    host.waitsOnChecks = () => {
      asked++;
      return true;
    };
    for (let i = 0; i < PROVIDER_TRIES; i++) {
      s.endings.set(WORKER, i % 3 ? "usage-limit" : "error");
      assert.ok((await nextTurn(s, WORKER))! <= 61, `try ${i + 1}`);
      if (i < PROVIDER_TRIES - 1) assert.equal(s.workClaims.runTasks(run)[0]!.listed, null, `after try ${i + 1}`);
    }
    await s.timers();
    const { listed } = s.workClaims.runTasks(run)[0]!;
    assert.deepEqual([asked, listed?.reason, listed?.last], [0, "stalled", "work-open"]);
    assert.equal(await nextTurn(s, WORKER, s.read, 300), null);
  }));

// Found by the third review: a word on its progress in the last of those turns bought one try more, and each time again.
test("a worker that reports before its provider stops it isn't asked more often for that", () =>
  within({}, async (s) => {
    const { run, ids } = await begun(s);
    let claim = "";
    await nextTurn(s, WORKER, async (session) => void (claim = await s.accept(ids.one!, session)));
    for (let i = 0; i < PROVIDER_TRIES; i++) {
      s.endings.set(WORKER, i % 3 ? "usage-limit" : "error");
      const says = async (session: string) => void (await s.call(session, "report_progress", { claim, note: `Step ${i + 1}.` }));
      assert.ok((await nextTurn(s, WORKER, says))! <= 61, `try ${i + 1}`);
      if (i < PROVIDER_TRIES - 1) assert.equal(s.workClaims.runTasks(run)[0]!.listed, null, `after try ${i + 1}`);
    }
    // What the report set off and the end of the turn share one pass, which can come a moment later.
    await passes(s, 2);
    assert.equal(s.workClaims.runTasks(run)[0]!.listed?.reason, "stalled");
    assert.equal(await nextTurn(s, WORKER, s.read, 300), null);
  }));

// Found by the same review: a restoration kept the resets of now with the turns of then. The next turn to get such a
// number was waited for until a reset from before it, for less than no time.
test("a reset from before a stop is never taken for that stop's, and one kept goes back with its turn", () => {
  const db = openDb(":memory:");
  try {
    const at = 1_800_000_000_000;
    db.prepare("INSERT INTO turn_records(session, started_at, ended_at, ended, closed_by, late) VALUES ('a:one', ?, ?, 'usage-limit', 'log', 0)").run(
      at - 1,
      at,
    );
    db.prepare("INSERT INTO team_provider_resets(session, turn, reset_at) VALUES ('a:one', 1, ?)").run(at - MINUTE);
    const stop = (reset: number | null) => providerStop(db, "a:one", at + 1, () => reset)!;
    assert.deepEqual([stop(at + 60 * MINUTE).reset, stop(at + 60 * MINUTE).wait], [at + 60 * MINUTE, 61 * MINUTE]);
    assert.deepEqual([stop(null).reset, stop(null).wait], [null, 5 * MINUTE]);
    assert.equal(ruleOf("team_provider_resets"), ruleOf("turn_records"));
  } finally {
    db.close();
  }
});

// Found by the independent review of 2 January 2027: once the reset had come, it was no longer known, and the session
// waited as long as it does without one. With a reset after 10 minutes that was an hour, and with one after 3 hours it
// was asked before the minute was over.
test("a reset stays what its stop is waited for once it has come, whatever the usage says by then, and after a restart", async () => {
  for (const [minutes, tries] of [
    [10, 5],
    [180, 1],
  ] as const)
    for (const after of ["stale", "fresh", "restart"] as const) {
      let windows = [{ label: "5h", usedPercent: 100, resetAt: null as number | null }];
      await within({ usage: () => windows }, async (s) => {
        await begun(s);
        s.endings.set(WORKER, "usage-limit");
        for (let i = 0; i < tries; i++) await nextTurn(s, WORKER);
        const reset = Date.now() + minutes * MINUTE;
        windows = [{ label: "5h", usedPercent: 100, resetAt: reset }];
        const due = reset + MINUTE;
        const what = `a reset after ${minutes} minutes, then a ${after} reading`;
        for (let i = 0; i < minutes; i++) {
          await s.timers();
          s.pass(MINUTE);
        }
        assert.ok(Date.now() >= reset && Date.now() < due, what);
        // The account is read anew right after its reset: nothing of the next window is used yet.
        if (after !== "stale") windows = [{ label: "5h", usedPercent: 0, resetAt: reset + 300 * MINUTE }];
        if (after === "restart") await s.restart();
        await s.timers();
        assert.deepEqual([waitOf(s, WORKER)?.hold, waitOf(s, WORKER)?.askAgainAt, s.waiting.length], ["usage-limit", due, 0], what);
        s.pass(MINUTE);
        await s.timers();
        assert.ok(
          s.waiting.some((w) => w.to === WORKER),
          `${what}: it is asked a minute after the reset`,
        );
      });
    }
});

test("a reset that is no longer said before it came isn't waited for", () =>
  within({ usage: () => [{ label: "5h", usedPercent: used, resetAt }] }, async (s) => {
    await begun(s);
    s.endings.set(WORKER, "usage-limit");
    await nextTurn(s, WORKER);
    resetAt = Date.now() + 180 * MINUTE;
    await passes(s, 2);
    assert.equal(waitOf(s, WORKER)?.askAgainAt, resetAt + MINUTE);
    // The account may be used again sooner: its plan was changed, or the session signed in to another one.
    used = 12;
    const asked = await nextTurn(s, WORKER);
    assert.ok(asked! <= 6, `asked ${asked} minutes after its last turn`);
  }));
let used = 100;

test("a worker that is there but stopped keeps its task unless the policy says otherwise; then a listed one is named after the grace time, and not one the same provider stops", () =>
  within({ peer: ["list_tasks", "claim_task", "report_progress", "release_task"] }, async (s) => {
    const { run, ids } = await begun(s);
    const named = () => s.workClaims.runTasks(run)[0]!.reservedFor;
    allow(s, run, { workers: [WORKER2] });
    s.endings.set(WORKER, "error");
    await nextTurn(s, WORKER);
    await nextTurn(s, WORKER);
    await passes(s, 30);
    assert.deepEqual([named(), acts(s, run)], [WORKER, []], "the owner didn't allow it");

    // It is allowed from now on. Its stop is as old as the record says, so the grace time has passed already: but the
    // turn it is in now is its own.
    allow(s, run, { workers: [WORKER2], replaceStopped: true, standing: true });
    await s.begin(WORKER);
    await passes(s, 2);
    assert.deepEqual([named(), acts(s, run)], [WORKER, []], "nobody is replaced in the middle of a turn");
    await s.end(WORKER, "ended", { ended: "usage-limit" });
    // A usage limit is its agent's: another session of the same one is no help, and nothing is done for its own sake.
    await passes(s, 15);
    assert.deepEqual([named(), acts(s, run)], [WORKER, []]);
    assert.equal(waitOf(s, WORKER)?.hold, "usage-limit");
    // One of another agent is.
    allow(s, run, { workers: [WORKER2, PEER], replaceStopped: true, standing: true });
    await passes(s, 2);
    assert.deepEqual([named(), acts(s, run)], [PEER, ["replace-worker"]]);
    assert.match(s.teamAutonomy.view(run).acts[0]!.reason, /stopped/i);
    assert.equal(s.workingState.task(ids.one!)!.status === "done", false);
  }));

test("the claim of a holder that stopped is ended only with both terms and with somebody to take the task, and what it then reports under it is refused", () =>
  within({}, async (s) => {
    const { run, ids } = await begun(s);
    await nextTurn(s, WORKER, async (session) => void (await s.accept(ids.one!, session)));
    const claim = () => s.workClaims.runTasks(run)[0]!.claim;
    const held = claim()!.id;
    s.endings.set(WORKER, "error");
    for (let i = 0; i < 5; i++) await nextTurn(s, WORKER);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    await passes(s, 3);
    assert.deepEqual([claim()!.id, claim()!.state, acts(s, run)], [held, "active", []], "without endGoneClaims its task stays its own");
    // With both, but the only one listed isn't there: nothing is taken from it for nobody.
    s.away.add(WORKER2);
    allow(s, run, { workers: [WORKER2], replaceStopped: true, endGoneClaims: true, standing: true });
    await passes(s, 3);
    assert.deepEqual([claim()!.state, acts(s, run), waitOf(s, WORKER)?.hold], ["active", [], "provider-error"]);
    allow(s, run, { workers: [WORKER2, OTHER], replaceStopped: true, endGoneClaims: true, standing: true });
    await passes(s, 3);
    assert.deepEqual(acts(s, run).sort(), ["end-claim", "replace-worker"]);
    assert.equal(s.workClaims.runTasks(run)[0]!.reservedFor, OTHER);
    // It returns, and the new worker has the task: nothing it writes under the old claim counts.
    const refused = await s.ask(WORKER, "report_progress", { claim: held, note: "I am back." });
    assert.equal(refused.ok, false);
    s.endings.delete(WORKER);
    await s.play(roles(s, OTHER));
    assert.deepEqual([s.workingState.task(ids.one!)!.status, s.workClaims.runTasks(run)[0]!.claim?.session], ["done", OTHER]);
  }));

test("a reviewer its provider stops is replaced as one that stalled, by the rule the owner set for reviewers", () =>
  within({}, async (s) => {
    const { run, ids } = await begun(s);
    allow(s, run, { reviewers: "any" });
    s.endings.set(REVIEWER, "error");
    const does = roles(s);
    await nextTurn(s, WORKER, does[WORKER]!);
    for (let i = 0; i < 5; i++) await nextTurn(s, REVIEWER);
    await passes(s, 2);
    assert.deepEqual([acts(s, run), s.workClaims.runTasks(run)[0]!.reviewer], [["replace-reviewer"], REVIEWER2]);
    await s.play({ ...does, [REVIEWER]: s.read, [REVIEWER2]: does[REVIEWER]! });
    assert.equal(s.workingState.task(ids.one!)!.status, "done");
  }));

test("a run is handed on from a leader its provider stops only with the term for it, and the handoff that waits says that it stopped", () =>
  within({}, async (s) => {
    toolsKnown(s);
    const run = s.start();
    allow(s, run, { standby: [OTHER] });
    s.endings.set(LEAD, "error");
    for (let i = 0; i < 6; i++) await nextTurn(s, LEAD);
    await passes(s, 2);
    assert.deepEqual([s.teamRuns.run(run)!.leaderSession, acts(s, run), s.teamAutonomy.view(run).handoff ?? null], [LEAD, [], null]);

    allow(s, run, { standby: [OTHER], replaceStopped: true, graceMinutes: 60, standing: true });
    await passes(s, 1);
    const handoff = s.teamAutonomy.view(run).handoff;
    assert.deepEqual([handoff?.leader, handoff?.stopped, handoff?.state], [LEAD, true, "grace"]);
    allow(s, run, { standby: [OTHER], replaceStopped: true, standing: true });
    await passes(s, 2);
    assert.deepEqual([s.teamRuns.run(run)!.leaderSession, acts(s, run), s.teamAutonomy.view(run).handoff ?? null], [OTHER, ["failover"], null]);
    assert.match(s.teamAutonomy.view(run).acts[0]!.reason, /stopped/i);
    // The plan is asked of the new one, with nobody's help.
    assert.notEqual(await nextTurn(s, OTHER, s.read, 5), null);
  }));

test("a leader that leaves a blocked worker waiting is told once more while the run is unattended, and only then counts as stopped", () =>
  within({}, async (s) => {
    toolsKnown(s);
    const blocks = async (more?: Record<string, unknown>) => {
      const { run, ids } = await begun(s);
      // What the leader was sent for the plan is read first, so what it gets from here on is about the worker.
      await nextTurn(s, LEAD);
      if (more) allow(s, run, more);
      await nextTurn(s, WORKER, async (session) => {
        const claim = await s.accept(ids.one!, session);
        await s.call(session, "report_progress", { claim, progress: "blocked", blocker: "Which port?" });
      });
      const told: number[] = [];
      for (let i = 0; i < 3; i++) {
        const minutes = await nextTurn(s, LEAD, s.read, 20);
        if (minutes !== null) told.push(minutes);
      }
      return { run, told };
    };
    // With the owner there it is told once, as before.
    const attended = await blocks();
    assert.equal(attended.told.length, 1);
    s.teamRuns.stop(attended.run);
    // Unattended it is told once more, and then no more.
    const left = await blocks({ standby: [OTHER], replaceStopped: true, graceMinutes: 40 });
    assert.equal(left.told.length, 2);
    assert.ok(s.workClaims.leaderStalled(left.run));
    assert.equal(s.teamRuns.run(left.run)!.leaderSession, LEAD);
    await passes(s, 42);
    assert.deepEqual([s.teamRuns.run(left.run)!.leaderSession, acts(s, left.run)], [OTHER, ["failover"]]);
    // Its successor is told of the same worker.
    assert.notEqual(await nextTurn(s, OTHER, s.read, 5), null);
    assert.equal(s.causes("task-blocked").length >= 2, true);
  }));

test("a turn its provider stopped is no time a session was asked: it is asked as often as any other before its work counts as left", () =>
  within({}, async (s) => {
    const { run } = await s.planned([task("one")]);
    const turns: string[] = [];
    for (let i = 0; i < 20 && !s.workClaims.runTasks(run)[0]!.listed; i++) {
      await s.timers();
      for (const { to } of [...s.waiting]) {
        if (to === WORKER && !turns.length) s.endings.set(WORKER, "error");
        else s.endings.delete(WORKER);
        if (to === WORKER) turns.push(s.endings.get(WORKER) ?? "read");
        await s.turn(to, s.read);
      }
      s.pass(MINUTE);
    }
    assert.deepEqual([turns, s.workClaims.runTasks(run)[0]!.listed?.reason], [["error", "read", "read"], "stalled"]);
  }));

test("a leader whose provider stopped the turn that told it of a blocked worker is told as often as any other", () =>
  within({}, async (s) => {
    const { run, ids } = await begun(s);
    await nextTurn(s, LEAD, s.read, 5);
    allow(s, run);
    await nextTurn(s, WORKER, async (session) => {
      const claim = await s.accept(ids.one!, session);
      await s.call(session, "report_progress", { claim, progress: "blocked", blocker: "Which port?" });
    });
    s.endings.set(LEAD, "error");
    assert.notEqual(await nextTurn(s, LEAD), null);
    s.endings.delete(LEAD);
    assert.notEqual(await nextTurn(s, LEAD), null);
    await passes(s, 1);
    assert.equal(s.workClaims.leaderStalled(run), null, "it was told once so far");
    assert.notEqual(await nextTurn(s, LEAD), null);
    await passes(s, 1);
    assert.ok(s.workClaims.leaderStalled(run));
  }));

test("what its provider stopped before the owner named a session costs it none of its grace time, as a reviewer and as a worker", () =>
  within({}, async (s) => {
    const { run, ids } = await begun(s);
    allow(s, run, { reviewers: "any", workers: [OTHER], replaceStopped: true, graceMinutes: 30 });
    /** An hour of turns of its own that its provider stops. It stops those to come as well. */
    const stops = async (session: string) => {
      s.endings.set(session, "error");
      for (let i = 0; i < 6; i++) {
        await s.begin(session);
        await s.end(session, "ended", { ended: "error" });
        s.pass(10 * MINUTE);
      }
    };
    /** After how many minutes the engine puts another in its place. Whoever is sent something reads it. */
    const replaced = async (kind: string) => {
      for (let minutes = 0; minutes < 60; minutes++) {
        await s.timers();
        if (acts(s, run).includes(kind as never)) return minutes;
        for (const { to } of [...s.waiting]) await s.turn(to, s.read);
        s.pass(MINUTE);
      }
      return null;
    };
    await nextTurn(s, WORKER);
    await stops(WORKER2);
    s.teamRuns.setAgent(ids.one!, WORKER2);
    const worker = await replaced("replace-worker");
    assert.ok(worker !== null && worker >= 29, `the worker after ${worker} minutes`);
    await nextTurn(s, OTHER, async (session) => void (await s.complete(ids.one!, await s.accept(ids.one!, session), session)));
    await stops(REVIEWER2);
    s.teamRuns.setReviewer(ids.one!, REVIEWER2);
    const reviewer = await replaced("replace-reviewer");
    assert.ok(reviewer !== null && reviewer >= 29, `the reviewer after ${reviewer} minutes`);
  }));

test("a worker that went away with a message that may have reached it is replaced as one that is gone, and the message isn't sent again", () =>
  within({}, async (s) => {
    s.answers.set(WORKER, "uncertain");
    const { run } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2] });
    await passes(s, 1);
    const [wake] = s.teamWakes.list().filter((w) => w.recipient === WORKER);
    assert.equal(wake!.state, "uncertain");
    await passes(s, 15);
    assert.deepEqual(acts(s, run), [], "it is there: nobody can tell that it didn't read it");
    s.away.add(WORKER);
    await passes(s, 9);
    assert.deepEqual(acts(s, run), [], "it is gone, and not yet for the time the owner set");
    await passes(s, 4);
    assert.deepEqual([acts(s, run), s.workClaims.runTasks(run)[0]!.reservedFor], [["replace-worker"], WORKER2]);
    assert.equal(s.dispatched.filter((d) => d.to === WORKER).length, 1);
  }));

test("a wake-up waits while little disk space is free, says so, and goes once there is some", () => {
  let free: number | undefined = 100;
  return within({ freeDiskMb: () => free }, async (s) => {
    const { ids } = await s.planned([task("one")]);
    await passes(s, 3);
    assert.deepEqual([waitOf(s, WORKER)!.hold, s.dispatched.length], ["low-disk", 0]);
    // A drive that can't be read says nothing of space.
    free = undefined;
    await s.play(roles(s));
    assert.equal(s.workingState.task(ids.one!)!.status, "done");
  });
});

test("turns its provider stopped are none of the times a session only reported", () =>
  within({}, async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    let claim = "";
    await s.turn(WORKER, async () => void (claim = await s.accept(ids.one!)));
    const reports: Turn = async (session) => {
      await s.read(session);
      await s.call(WORKER, "report_progress", { claim, progress: "in_progress", note: "Still looking into it." });
    };
    s.endings.set(WORKER, "error");
    for (let i = 0; i < TEAM_DEFAULTS.reportsOnly; i++) assert.notEqual(await nextTurn(s, WORKER), null);
    s.endings.delete(WORKER);
    const listed = () => s.workClaims.runTasks(run)[0]!.listed?.reason ?? null;
    for (let i = 0; i < TEAM_DEFAULTS.reportsOnly; i++) {
      assert.equal(listed(), null, `after ${i} reports`);
      assert.notEqual(await nextTurn(s, WORKER, reports), null, `report ${i + 1}`);
    }
    await s.timers();
    assert.equal(listed(), "stalled");
  }));
