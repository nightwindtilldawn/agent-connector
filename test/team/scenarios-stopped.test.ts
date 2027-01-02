// Of the owner's 36 scenarios (test/team/scenarios.ts), those in which a session is there and does nothing, or went
// away with a message that may have reached it, on the engine as it is composed (test/team-engine.ts): what the run does
// by itself under a policy, and that the rest of it goes on (04, 05, 06, 17, 32, 36). Nothing but the engine's own
// deliveries starts a turn here, and the owner does nothing that the test doesn't name.
import "./homes.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { TEAM_DEFAULTS } from "../../src/api-types.ts";
import { engine, LEAD, OTHER, REVIEWER, REVIEWER2, type Setup, task, type Turn, WORKER, WORKER2 } from "../team-engine.ts";

const MINUTE = 60_000;

async function within(run: (s: Setup) => Promise<void>) {
  const s = await engine({ quickLooks: true });
  // Every client reported the tools that leading takes: no relay runs here (test/team/succession.test.ts tests that).
  Object.assign(s.teamLeadership, { listedBy: () => ({ id: "tools", state: "met", says: "" }) });
  try {
    await run(s);
  } finally {
    await s.close();
  }
}

/** Takes what it is offered, and does all it holds. */
const works =
  (s: Setup): Turn =>
  async (session) => {
    for (const t of (await s.read(session)).tasks as any[]) {
      const claim = t.offer ? await s.accept(t.id, session) : t.claim?.id;
      if (claim && !t.claim?.proposal) await s.complete(t.id, claim, session);
    }
  };
const reviews =
  (s: Setup): Turn =>
  async (session) => {
    for (const t of (await s.read(session)).tasks as any[])
      if (t.review && !t.review.myVerdict) await s.approve(await s.take(t.review.proposal.id, session), session);
  };
/** What the owner allows the run for the night. */
const allow = (s: Setup, run: string, more: Record<string, unknown>) =>
  void s.teamAutonomy.owner({
    action: "set",
    run,
    revision: s.teamAutonomy.view(run).policy?.revision ?? 0,
    standing: s.teamAutonomy.view(run).stands,
    minutes: 1200,
    graceMinutes: 10,
    ...more,
  } as never);
const acts = (s: Setup, run: string) => s.teamAutonomy.view(run).acts.map((a) => a.kind);
const taskOf = (s: Setup, run: string, key = "one") => s.workClaims.runTasks(run).find((t) => t.key === key)!;
const states = (s: Setup, run: string) => s.workClaims.runTasks(run).map((t) => [t.key, t.status, t.listed?.reason ?? null]);
const ended = (s: Setup, run: string) => [s.teamRuns.run(run)!.state, s.teamRuns.run(run)!.reason];
const COMPLETED = ["ended", "completed"];
const sentTo = (s: Setup, session: string) => s.dispatched.filter((d) => d.to === session).length;
const turnsOf = (ran: string[], session: string) => ran.filter((r) => r === session).length;
/**
 * The engine at work, a pass a minute, until nothing has come for `quiet` minutes: each delivery becomes a turn of its
 * session, which does what `does` says. A message whose arrival nobody can tell never arrives here. Returns whose turns ran.
 */
async function night(s: Setup, does: Record<string, Turn>, quiet = 45): Promise<string[]> {
  const ran: string[] = [];
  for (let still = 0; still < quiet; still++) {
    await s.timers();
    while (s.waiting.length) {
      const { to } = s.waiting[0]!;
      if (s.answers.has(to) || s.away.has(to)) {
        s.waiting.shift();
        continue;
      }
      assert.ok(ran.length < 40, `more than 40 turns: ${ran.join()}`);
      ran.push(to);
      await s.turn(to, does[to] ?? s.read);
      await s.timers();
      still = 0;
    }
    s.pass(MINUTE);
  }
  return ran;
}

test("Scenario 05: a worker that is there and never takes its offer is asked twice, and under the owner's policy a listed session does the task instead", () =>
  within(async (s) => {
    const { run } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2] });
    const roles = { [WORKER2]: works(s), [REVIEWER]: reviews(s) };
    const asked = await night(s, roles);
    // Its session is there, and without the term for one that stopped the task waits for it or for the owner.
    assert.deepEqual([turnsOf(asked, WORKER), turnsOf(asked, WORKER2)], [2, 0]);
    assert.deepEqual([states(s, run), taskOf(s, run).reservedFor, acts(s, run)], [[["one", "open", "stalled"]], WORKER, []]);

    allow(s, run, { workers: [WORKER2], replaceStopped: true, standing: true });
    const ran = await night(s, roles);
    assert.deepEqual([acts(s, run), ended(s, run), turnsOf(ran, WORKER)], [["replace-worker"], COMPLETED, 0]);
    assert.equal(taskOf(s, run).claim?.session, WORKER2);
  }));

test("Scenario 32: a worker that only ever reports is asked a bounded number of times, and under the owner's policy its claim ends and a listed session does the task", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true, endGoneClaims: true });
    let held = "";
    const ran = await night(s, {
      async [WORKER](session) {
        await s.read(session);
        if (held) await s.ask(session, "report_progress", { claim: held, progress: "in_progress", note: "Still looking into it." });
        else held = await s.accept(ids.one!, session);
      },
      [WORKER2]: works(s),
      [REVIEWER]: reviews(s),
    });
    // The turn in which it took the task, and then the turns that reports alone are worth.
    assert.equal(turnsOf(ran, WORKER), 1 + TEAM_DEFAULTS.reportsOnly, ran.join());
    assert.deepEqual([acts(s, run).sort(), ended(s, run)], [["end-claim", "replace-worker"], COMPLETED]);
    assert.equal(taskOf(s, run).claim?.session, WORKER2);
    // It goes on reporting all the same: nothing it writes under the claim it had counts.
    assert.equal((await s.ask(WORKER, "report_progress", { claim: held, note: "Nearly there." })).ok, false);
  }));

test("Scenario 06: a leader that went away with a message that may have reached it is replaced by the owner's standby, which answers what waited, and nothing is sent to the first one again", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    allow(s, run, { standby: [OTHER] });
    let claim = "";
    // Its worker is blocked. The leader's client answers the wake-up for that in a way nobody can tell.
    await night(
      s,
      {
        async [WORKER](session) {
          claim = await s.accept(ids.one!, session);
          s.answers.set(LEAD, "uncertain");
          await s.call(session, "report_progress", { claim, progress: "blocked", blocker: "Which port?" });
        },
      },
      20,
    );
    const lost = s.teamWakes.list().filter((w) => w.recipient === LEAD && w.state === "uncertain");
    const sent = sentTo(s, LEAD);
    assert.deepEqual([lost.length, s.teamRuns.run(run)!.leaderSession, acts(s, run)], [1, LEAD, []], "while it is there it may have read it");

    s.away.add(LEAD);
    const ran = await night(s, {
      async [OTHER](session) {
        const { tasks } = await s.read(session);
        if (tasks.flatMap((t: any) => t.overseen?.needsAttention ?? []).some((x: any) => x.item === "blocker")) await s.say(session, WORKER, "Port 4000.");
      },
      [WORKER]: works(s),
      [REVIEWER]: reviews(s),
    });
    assert.deepEqual([acts(s, run), ran, ended(s, run)], [["failover"], [OTHER, WORKER, REVIEWER], COMPLETED]);
    assert.equal(taskOf(s, run).claim?.id, claim, "its worker kept the task");
    assert.equal(sentTo(s, LEAD), sent, "the message that may have arrived was never sent again");
  }));

test("Scenario 17: a wake-up that may not have reached a session that is there is named to the owner and never sent again, and the work of the others goes on meanwhile", () =>
  within(async (s) => {
    s.answers.set(WORKER, "uncertain");
    const { run, ids } = await s.planned([task("one"), task("two", { agent: WORKER2 }), task("three", { agent: WORKER2, dependencies: ["two"] })]);
    allow(s, run, { workers: [OTHER], reviewers: "any", standby: [OTHER] });
    const roles = { [WORKER]: works(s), [WORKER2]: works(s), [REVIEWER]: reviews(s) };
    const ran = await night(s, roles);
    assert.deepEqual(
      states(s, run),
      [
        ["one", "open", null],
        ["two", "done", null],
        ["three", "done", null],
      ],
      ran.join(),
    );
    assert.deepEqual([sentTo(s, WORKER), turnsOf(ran, WORKER), ended(s, run)[0]], [1, 0, "running"]);
    const check = await s.overnight(run);
    const line = check!.lines.find((l) => l.id === "wake-uncertain");
    assert.deepEqual([check!.goesOn, line?.when, line?.session, line?.keys], ["no", "now", WORKER, ["one"]]);

    // The owner says that it didn't arrive. What it was for is asked once more, by another message.
    s.answers.delete(WORKER);
    s.teamWakes.dismiss(s.teamWakes.list().find((w) => w.recipient === WORKER && w.state === "uncertain")!.id);
    await night(s, roles);
    assert.deepEqual([sentTo(s, WORKER), s.workingState.task(ids.one!)!.status, ended(s, run)], [2, "done", COMPLETED]);
  }));

test("Scenario 17: a worker that went away with a message that may have reached it is replaced, and the session named in its place does the task in the same folder", () =>
  within(async (s) => {
    s.answers.set(WORKER, "uncertain");
    const { run } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2] });
    await night(s, {}, 2);
    s.away.add(WORKER);
    const ran = await night(s, { [WORKER2]: works(s), [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run), sentTo(s, WORKER)], [["replace-worker"], COMPLETED, 1], ran.join());
  }));

test("Scenario 17: under the owner's policy a worker that is there and silent with an offer that may have reached it is replaced, and can't take the task any more", () =>
  within(async (s) => {
    s.answers.set(WORKER, "uncertain");
    const { run, ids } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    const ran = await night(s, { [WORKER2]: works(s), [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run), sentTo(s, WORKER), sentTo(s, WORKER2)], [["replace-worker"], COMPLETED, 1, 1], ran.join());
    assert.equal(taskOf(s, run).claim?.session, WORKER2);
    assert.equal(s.teamAutonomy.view(run).acts[0]!.reason, "The named worker's session stopped, and the task waited for it.");
    // The message reached it after all, hours later: there is nothing for it to take, and nobody does the task twice.
    assert.deepEqual(
      (await s.read(WORKER)).tasks.filter((t: any) => t.offer || t.claim).map((t: any) => t.id),
      [],
      ids.one,
    );
  }));

/** Turns the offers of these tasks down as often as it says, and does everything else. */
const declines =
  (s: Setup, ids: readonly string[], times: number, asked: string[] = []): Turn =>
  async (session) => {
    for (const t of (await s.read(session)).tasks as any[]) {
      if (t.offer && ids.includes(t.id) && asked.length < times) {
        asked.push(t.id);
        await s.call(session, "release_task", { offer: t.offer.id });
      } else {
        const claim = t.offer ? await s.accept(t.id, session) : t.claim?.id;
        if (claim && !t.claim?.proposal) await s.complete(t.id, claim, session);
      }
    }
  };

test("Scenario 36: a task that its worker turned down while it had other work is offered to it again once it holds nothing, without the owner", () =>
  within(async (s) => {
    s.workClaims.setSettings(s.project, { limits: { claimsPerSession: 3 } });
    const { run, ids } = await s.planned([task("one"), task("two")]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    // Nobody could take the worker's place.
    s.away.add(WORKER2);
    // It holds the first for an hour before it is done with it.
    const since = Date.now();
    const at: number[] = [];
    const turn: Turn = async (session) => {
      for (const t of (await s.read(session)).tasks as any[]) {
        if (t.id === ids.two && t.offer && !at.length) {
          at.push(Date.now());
          await s.call(session, "release_task", { offer: t.offer.id });
        } else if (t.offer) {
          const claim = await s.accept(t.id, session);
          if (t.id !== ids.two) continue;
          at.push(Date.now());
          await s.complete(t.id, claim, session);
        } else if (t.claim && !t.claim.proposal && Date.now() - since > 60 * MINUTE) await s.complete(t.id, t.claim.id, session);
      }
    };
    for (let minutes = 0; minutes < 61; minutes++) {
      await s.timers();
      while (s.waiting.length) await s.turn(s.waiting[0]!.to, turn);
      s.pass(MINUTE);
    }
    assert.deepEqual([acts(s, run), taskOf(s, run, "two").listed?.reason], [[], "offer-declined"], "its hands are full still");
    await s.turn(WORKER, turn);
    await night(s, { [WORKER]: turn, [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run), at.length, taskOf(s, run, "two").claim?.session], [["offer-again"], COMPLETED, 2, WORKER]);
  }));

test("Scenario 36: a worker that turns a task down every time is asked three times more, and then the task is the owner's", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    s.away.add(WORKER2);
    const asked: string[] = [];
    await night(s, { [WORKER]: declines(s, [ids.one!], 99, asked) }, 480);
    assert.deepEqual([asked.length, acts(s, run), states(s, run)], [4, ["offer-again", "offer-again", "offer-again"], [["one", "open", "offer-declined"]]]);
  }));

test("Scenario 36: a task that its worker took after all and gave back, or whose claim the owner ended, is never offered to it again by itself", () =>
  within(async (s) => {
    s.workClaims.setSettings(s.project, { mode: "allow" });
    const { run, ids } = await s.planned([task("one"), task("two", { agent: WORKER2 })]);
    allow(s, run, { standby: [OTHER], replaceStopped: true });
    // Each turns its offer down, then takes the task by itself. One gives it back, and the owner ends the other's claim.
    const takes = async (session: string, id: string) => {
      await s.turn(session, async () => void (await s.call(session, "release_task", { offer: s.offerOf(id) })));
      await s.turn(session, async () => void (await s.call(session, "claim_task", { task: id })));
      return s.workClaims.runTasks(run).find((t) => t.task === id)!.claim!.id;
    };
    await s.timers();
    const claim = await takes(WORKER, ids.one!);
    await s.turn(WORKER, async () => void (await s.call(WORKER, "release_task", { claim, reason: "It needs somebody else." })));
    await s.workClaims.revokeClaim(await takes(WORKER2, ids.two!));
    await night(s, {}, 60);
    assert.deepEqual(
      [acts(s, run), states(s, run)],
      [
        [],
        [
          ["one", "open", "claim-released"],
          ["two", "open", "claim-revoked"],
        ],
      ],
    );
  }));

test("Scenario 36: a task that was turned down goes to a session the owner allowed before it goes to the same one again, and without the owner's word to nobody", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    await night(s, { [WORKER]: declines(s, [ids.one!], 1) }, 60);
    allow(s, run, { workers: [], standby: [OTHER], replaceStopped: false });
    await night(s, { [WORKER]: works(s) }, 60);
    assert.deepEqual([acts(s, run), states(s, run)], [[], [["one", "open", "offer-declined"]]]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    await night(s, { [WORKER]: works(s), [WORKER2]: works(s), [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run), taskOf(s, run).claim?.session], [["replace-worker"], COMPLETED, WORKER2]);
  }));

test("Scenario 17: a worker that reads its tasks before half an hour is over keeps an offer that may not have reached it, and a turn of it that goes on is no silence", () =>
  within(async (s) => {
    s.answers.set(WORKER, "uncertain");
    const { run } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    await night(s, {}, 20);
    assert.deepEqual([acts(s, run), taskOf(s, run).reservedFor], [[], WORKER], "its message may still be on the way");
    // The owner isn't needed for it: the check says what happens if the session stays silent.
    const line = (await s.overnight(run))!.lines.find((l) => l.id === "wake-uncertain");
    assert.deepEqual([line?.when, line?.keys, /another session takes its part\.$/.test(line?.says ?? "")], ["if", ["one"], true], line?.says);
    s.answers.delete(WORKER);
    await s.turn(WORKER, works(s));
    await night(s, { [WORKER]: works(s), [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run), taskOf(s, run).claim?.session], [[], COMPLETED, WORKER]);
  }));

test("Scenario 17: a session whose client shows it at work is no silent one, whatever its log says, and is left alone for half an hour after a short turn too", () =>
  within(async (s) => {
    s.answers.set(WORKER, "uncertain");
    const { run } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    await s.timers();
    s.pass(MINUTE);
    // A turn of a second that its log tells of, and then its client is in one that it doesn't.
    s.writesLog(WORKER, { phase: "start" });
    s.pass(1000);
    s.writesLog(WORKER, { phase: "end" });
    await s.readLogs();
    await night(s, {}, 25);
    assert.deepEqual([acts(s, run), taskOf(s, run).reservedFor], [[], WORKER], "its half hour goes on after a short turn");
    s.busy(WORKER);
    await night(s, {}, 90);
    assert.deepEqual([acts(s, run), taskOf(s, run).reservedFor], [[], WORKER], "its client shows it at work");
    s.leaves(WORKER);
    await night(s, { [WORKER2]: works(s), [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run)], [["replace-worker"], COMPLETED]);
  }));

test("Scenario 17: a session that is silent with a message that may have reached it is nobody's replacement", () =>
  within(async (s) => {
    s.answers.set(WORKER, "uncertain");
    s.answers.set(WORKER2, "uncertain");
    // Apart, so that both offers leave at once: in one folder the second waits for the first one's turn.
    await s.moves(WORKER2, join(s.folder, "second"));
    const { run } = await s.planned([task("one"), task("two", { agent: WORKER2 })]);
    allow(s, run, { workers: [WORKER, WORKER2, OTHER], replaceStopped: true });
    await night(s, { [OTHER]: works(s), [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run)], [["replace-worker", "replace-worker"], COMPLETED]);
    assert.deepEqual([taskOf(s, run, "one").claim?.session, taskOf(s, run, "two").claim?.session], [OTHER, OTHER]);
  }));

test("Scenario 17: a silent session is left alone by a pass that can't tell whether it is there, and replaced once it is known to be", () =>
  within(async (s) => {
    s.answers.set(WORKER, "uncertain");
    const { run } = await s.planned([task("one")]);
    allow(s, run, { workers: [WORKER2], replaceStopped: true });
    const deps = (s.teamAutonomy as unknown as { deps: { presence: (session: string) => Promise<string> } }).deps;
    const presence = deps.presence;
    deps.presence = async (session) => (session === WORKER ? "unknown" : presence(session));
    await night(s, {}, 60);
    assert.deepEqual([acts(s, run), taskOf(s, run).reservedFor], [[], WORKER]);
    deps.presence = presence;
    await night(s, { [WORKER2]: works(s), [REVIEWER]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run)], [["replace-worker"], COMPLETED]);
  }));

test("Scenario 06: under the owner's policy a leader that is there and silent with a message that may have reached it is replaced, and nothing is sent to the first one again", () =>
  within(async (s) => {
    const { run, ids } = await s.planned([task("one")]);
    allow(s, run, { standby: [OTHER], replaceStopped: true });
    const ran = await night(s, {
      async [WORKER](session) {
        const mine = (await s.read(session)).tasks as any[];
        if (mine.some((t) => t.offer)) {
          const claim = await s.accept(ids.one!, session);
          s.answers.set(LEAD, "uncertain");
          await s.call(session, "report_progress", { claim, progress: "blocked", blocker: "Which port?" });
        } else await works(s)(session);
      },
      async [OTHER](session) {
        const { tasks } = await s.read(session);
        if (tasks.flatMap((t: any) => t.overseen?.needsAttention ?? []).some((x: any) => x.item === "blocker")) await s.say(session, WORKER, "Port 4000.");
      },
      [REVIEWER]: reviews(s),
    });
    const [passed] = s.teamAutonomy.view(run).acts;
    assert.deepEqual([acts(s, run), ended(s, run), passed!.detail.to], [["failover"], COMPLETED, OTHER], ran.join());
    assert.equal(s.teamWakes.list().filter((w) => w.recipient === LEAD && w.state === "uncertain").length, 1, "what may have arrived was never sent again");
  }));

test("Scenario 08: a reviewer that is there and silent with a request that may have reached it is replaced after the grace time, and the other one decides", () =>
  within(async (s) => {
    s.answers.set(REVIEWER, "uncertain");
    const { run } = await s.planned([task("one")]);
    allow(s, run, { reviewers: "any" });
    const ran = await night(s, { [WORKER]: works(s), [REVIEWER2]: reviews(s) });
    assert.deepEqual([acts(s, run), ended(s, run), sentTo(s, REVIEWER)], [["replace-reviewer"], COMPLETED, 1], ran.join());
    assert.equal(s.teamAutonomy.view(run).acts[0]!.reason, "A request to review may or may not have reached the named reviewer, which has been silent since.");
  }));

test("Scenario 08: a reviewer that was listed for doing nothing and then takes the review up keeps it while it is at it, and its verdict counts", () =>
  within(async (s) => {
    const { run } = await s.planned([task("one")]);
    allow(s, run, { reviewers: "any", graceMinutes: 20 });
    await night(s, { [WORKER]: works(s), [REVIEWER]: s.read }, 4);
    const shown = taskOf(s, run);
    assert.deepEqual([shown.listed?.reason, shown.listed?.last, acts(s, run)], ["stalled", "review-ready", []]);
    await s.begin(REVIEWER);
    await s.read(REVIEWER);
    const review = await s.take(shown.proposal!.id, REVIEWER);
    for (let i = 0; i < 9; i++) {
      s.pass(5 * MINUTE);
      await s.timers();
    }
    assert.deepEqual([acts(s, run), taskOf(s, run).reviewer], [[], REVIEWER], "it is in the turn it took the review up in");
    // Its log says the turn is over, and its client shows it at work.
    await s.end(REVIEWER);
    s.busy(REVIEWER);
    for (let i = 0; i < 9; i++) {
      s.pass(5 * MINUTE);
      await s.timers();
    }
    assert.deepEqual([acts(s, run), taskOf(s, run).reviewer], [[], REVIEWER], "its client shows it at work");
    await s.approve(review, REVIEWER);
    assert.deepEqual(acts(s, run), [], "its verdict counts");
    s.leaves(REVIEWER);
    await night(s, {});
    assert.deepEqual(ended(s, run), COMPLETED);
  }));

test("Scenario 08: a reviewer that takes the review up late and then stops again, or closes in that turn, is replaced after the grace time", async () => {
  for (const closes of [false, true])
    await within(async (s) => {
      const { run } = await s.planned([task("one")]);
      allow(s, run, { reviewers: "any", graceMinutes: 20 });
      await night(s, { [WORKER]: works(s), [REVIEWER]: s.read }, 4);
      await s.begin(REVIEWER);
      await s.read(REVIEWER);
      await s.take(taskOf(s, run).proposal!.id, REVIEWER);
      if (closes) await s.end(REVIEWER, "gone");
      else await s.end(REVIEWER);
      for (let i = 0; i < 3; i++) {
        s.pass(5 * MINUTE);
        await s.timers();
      }
      assert.deepEqual(acts(s, run), [], "its time begins where it took the review up");
      await night(s, { [REVIEWER]: s.read, [REVIEWER2]: reviews(s) }, 90);
      assert.deepEqual([acts(s, run), ended(s, run)], [["replace-reviewer"], COMPLETED], String(closes));
    });
});

test("Scenario 04: a worker whose turn shows no sign of work for hours is the owner's to see while the other tasks are done, and its own goes on once that turn ends", () =>
  within(async (s) => {
    // The others have a folder of their own: a session that shares one waits half an hour for a turn that is open there.
    for (const session of [WORKER2, REVIEWER]) await s.moves(session, join(s.folder, "second"));
    const { run, ids } = await s.planned([task("one"), task("two", { agent: WORKER2 }), task("three", { agent: WORKER2, dependencies: ["two"] })]);
    // All that a policy can allow. A turn that is open is its session's own, whatever the policy says.
    allow(s, run, { workers: [OTHER], standby: [OTHER], reviewers: "any", endGoneClaims: true, replaceStopped: true });
    await s.begin(WORKER);
    const claim = await s.accept(ids.one!);
    const ran = await night(s, { [WORKER2]: works(s), [REVIEWER]: reviews(s) }, 5);
    for (let i = 0; i < 12; i++) {
      s.pass(10 * MINUTE);
      await s.timers();
    }
    assert.deepEqual(
      states(s, run),
      [
        ["one", "open", "turn-quiet"],
        ["two", "done", null],
        ["three", "done", null],
      ],
      ran.join(),
    );
    assert.deepEqual([taskOf(s, run).claim?.id, acts(s, run), turnsOf(ran, WORKER)], [claim, [], 0]);

    await s.end(WORKER);
    await night(s, { [WORKER]: works(s), [REVIEWER]: reviews(s) }, 5);
    assert.deepEqual([ended(s, run), taskOf(s, run).claim?.id], [COMPLETED, claim]);
  }));

test("Scenario 36: a worker and a leader that do nothing with the owner away: each is asked twice, the other task is done, and the rest stands listed without another turn", () =>
  within(async (s) => {
    const { run } = await s.planned([task("one"), task("two", { agent: WORKER2 })]);
    // The policy names nobody who could take the task over.
    allow(s, run, { reviewers: "any" });
    const ran = await night(s, { [WORKER2]: works(s), [REVIEWER]: reviews(s) });
    const stalls = s.teamWakes.list().filter((w) => w.recipient === LEAD && w.causes.some((c) => c.reason === "task-stalled"));
    assert.deepEqual([turnsOf(ran, WORKER), stalls.length], [2, 2], ran.join());
    const STANDS = [
      ["one", "open", "stalled"],
      ["two", "done", null],
    ];
    assert.deepEqual(states(s, run), STANDS);
    const { turnsUsed } = s.teamRuns.run(run)!;
    await s.restart();
    for (let hour = 0; hour < 8; hour++) {
      s.pass(60 * MINUTE);
      await s.timers();
    }
    assert.deepEqual([s.teamRuns.run(run)!.turnsUsed, s.teamRuns.run(run)!.state, states(s, run)], [turnsUsed, "running", STANDS]);
  }));
