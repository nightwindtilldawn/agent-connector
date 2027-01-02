// Part 5 of 7. This was one file, split by running time so that CI runs the parts side by side: 6 more are
// beside it (test/team-baselines.test.ts is the first), and what they share is in test/team-baselines-setup.ts.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openDb } from "../src/db.ts";
import { TeamBaselines } from "../src/team-baselines.ts";
import { WORKER, OTHER, REVIEWER, wait, folder, git, setup, quickStore, found, failingLooks, does, turnOn, afterCommits } from "./team-baselines-setup.ts";

/** `begins` is awaited as each look at a folder begins, with that folder. */
function beginLooks(t: TestContext, begins: (key: string) => Promise<unknown>) {
  const made = TeamBaselines.prototype as unknown as { take(folder: string, key: string): Promise<unknown> };
  const { take } = made;
  t.mock.method(made, "take", async function (this: typeof made, folder: string, key: string) {
    await begins(key);
    return take.call(this, folder, key);
  });
}

test("the commit that ends a session's claim by completing its task holds the offer of its task that waited for room", async (t) => {
  quickStore(t, () => {});
  const s = await setup(folder(t, "ac-team-room-"), { also: [2, 3].map((n) => ({ key: `task-${n}`, agent: WORKER, after: ["one"] })) });
  const project = s.parts.projects.contactPlacement(s.project)!.project!.id;
  s.parts.workClaims.setSettings(project, { limits: { claimsPerSession: 1 } });
  const states = afterCommits(s);
  assert.deepEqual(await does(s, 0, "one.txt"), ["done", []]);
  assert.deepEqual(states, ["open:1 open:0 open:0", "done:1 open:1 open:0"]);
  // The third waited for nothing but room: the commit that completes the second makes it.
  assert.deepEqual(await does(s, 1, "two.txt"), ["done", []]);
  assert.deepEqual(states.slice(2), ["done:1 done:1 open:1"]);
  await s.stop();
});

test("the owner's confirmation of a run's task, and their own edit of it to Done, offer what waited for it in the same commit", async (t) => {
  quickStore(t, () => {});
  for (const way of ["confirms", "edits", "edits with no proposal"] as const) {
    const s = await setup(folder(t, "ac-team-owner-commit-"), { second: "after", tree: true, repository: "project", where: { [OTHER]: "../tree" } });
    const claim = await turnOn(s, 0, "one.txt");
    const { revision } = s.view();
    const report = { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] };
    const made =
      way === "edits with no proposal"
        ? { ok: true, proposal: "" }
        : await s.call(WORKER, "report_progress", { claim, proposal: { revision, evidence: [{ label: "check", ref: "ran it" }], report } });
    assert.equal(made.ok, true, JSON.stringify(made));
    await s.settled();
    const { schema, revision: _, createdAt, updatedAt, ...one } = s.parts.workingState.task(s.view().task)! as unknown as Record<string, unknown>;
    const states = afterCommits(s);
    // What the page shows is what is confirmed: a press that finds something new shows it first, and the next one confirms.
    const press = async () => {
      const shown = s.view().proposal?.shown;
      if (way === "confirms") return (await s.parts.workClaims.confirmProposal(made.proposal, shown)).state === "confirmed";
      const edit = s.parts.workClaims.editTask({ ...one, status: "done", evidence: [{ label: "seen", ref: "mine" }] }, revision, shown);
      return edit.then(
        () => true,
        (error) => {
          if (!/shown|changed/i.test(String(error))) throw error;
          return false;
        },
      );
    };
    if (!(await press())) assert.equal(await press(), true, way);
    assert.deepEqual(states, ["open:1 open:0", "done:1 open:1"], way);
    await s.settled();
    assert.deepEqual(await does(s, 1, "../tree/two.txt"), ["done", []], way);
    await s.stop();
  }
});

test("where the completed task's own folder takes long to look at, the next session's folder is looked at once more after it, and the completing commit offers on that look", async (t) => {
  quickStore(t, () => {});
  let [slow, next, s] = [false, 0, undefined as Awaited<ReturnType<typeof setup>> | undefined];
  beginLooks(t, async (key) => {
    if (!slow) return;
    if (key.endsWith("tree")) return void next++;
    await wait(700);
    // Once the look at the next session's folder, begun in the same moment, is long over.
    if (next === 1) s!.delete("../tree/old-1.txt");
    // Longer than a look is waited for, so that one counts as long over.
    await wait(700);
  });
  s = await setup(folder(t, "ac-team-long-own-"), { second: "after", tree: true, repository: "project", where: { [OTHER]: "../tree" } });
  const states = afterCommits(s);
  const { deps } = s.parts.teamBaselines as unknown as { deps: { waitMs?: number } };
  const first = () => {
    [slow, deps.waitMs] = [true, 500];
  };
  assert.deepEqual(await does(s, 0, "one.txt", first), ["done", []]);
  [slow, deps.waitMs] = [false, undefined];
  assert.deepEqual([states, existsSync(join(s.project, "../tree/old-1.txt"))], [["open:1 open:0", "done:1 open:1"], false]);
  assert.ok(next >= 2, `${next} looks at the next session's folder`);
  // What was deleted there before that second look isn't about the next task.
  assert.deepEqual(await does(s, 1, "../tree/two.txt"), ["done", []]);
  await s.stop();
});

// The same sentence of the ADR: "or the end of another of that session's claims or offers." The worker may hold one
// task at a time here, so its second task waits for room. However its claim or its offer of the first ends, the
// commit that ends it holds the offer of the second: an engine that stops right after it leaves both.
{
  type Engine = Awaited<ReturnType<typeof setup>>;
  const MINUTE = 60_000;
  const clock = { ahead: 0 };
  const ways: ReadonlyArray<[name: string, held: boolean, ends: (s: Engine, claim: string) => Promise<unknown>, after: string]> = [
    ["the agent declines its offer", false, (s) => s.call(WORKER, "release_task", { offer: s.view().offer!.id }), "open/declined/ open/pending/"],
    [
      "the agent releases its claim",
      true,
      (s, claim) => s.call(WORKER, "release_task", { claim, reason: "Not mine to do." }),
      "open/accepted/released open/pending/",
    ],
    ["the owner ends its claim", true, (s, claim) => s.parts.workClaims.ownerRevokes(claim), "open/accepted/revoked open/pending/"],
    ["the owner withdraws its offer", false, (s) => s.parts.workClaims.ownerWithdraws(s.view().offer!.id), "open/withdrawn/ open/pending/"],
    [
      "its claim lapses, at the engine's pass",
      true,
      async (s) => {
        clock.ahead += MINUTE + 1000;
        await s.parts.sweep();
      },
      "open/accepted/lapsed open/pending/",
    ],
    [
      "its offer expires, at the engine's pass",
      false,
      async (s) => {
        clock.ahead += MINUTE + 1000;
        await s.parts.sweep();
      },
      "open/expired/ open/pending/",
    ],
    [
      // As the owner's page sends it (src/server.ts): the reading, then the act. The other session is offered the
      // first task in that commit too.
      "the owner names another worker for the task it is offered",
      false,
      async (s) => {
        await s.parts.workClaims.readForTask(s.view().task, OTHER);
        s.parts.teamRuns.setAgent(s.view().task, OTHER);
      },
      "open/ended,pending/ open/pending/",
    ],
    [
      "the owner cancels the task it holds",
      true,
      (s) => {
        const { schema, revision, createdAt, updatedAt, ...one } = s.parts.workingState.task(s.view().task)! as unknown as Record<string, unknown>;
        return s.parts.workClaims.editTask({ ...one, status: "cancelled" }, revision);
      },
      "cancelled/accepted/superseded open/pending/",
    ],
  ];
  for (const [name, held, ends, after] of ways)
    test(`the commit that ends a session's claim or offer holds the offer of its task that waited for room: ${name}`, async (t) => {
      quickStore(t, () => {});
      const now = Date.now;
      t.mock.method(Date, "now", () => now() + clock.ahead);
      // The other session works in a folder of its own, so a look for it says nothing of the worker's.
      const s = await setup(folder(t, "ac-team-end-commit-"), {
        tree: true,
        repository: "project",
        where: { [OTHER]: "../tree" },
        also: [{ key: "task-2", agent: WORKER, after: [] }],
        limits: { claimsPerSession: 1, lapseAfterMs: MINUTE, offerExpiresAfterMs: MINUTE },
      });
      const claim = held ? await s.claim() : "";
      const states = afterCommits(s, true);
      assert.equal(states[0], held ? "open/accepted/active open//" : "open/pending/ open//", name);
      await ends(s, claim);
      assert.deepEqual(states.slice(1), [after], name);
      await s.stop();
    });

  // Each of those calls waits for a reading before its transaction. What changes during that wait is decided on as if
  // it had changed just before the call: nothing asked before the reading decides anything after it.
  type Ids = { task: string; offer: string; claim: string; proposal: string; edit: () => [Record<string, unknown>, number] };
  const proposes = async (s: Engine, claim: string) => {
    const { revision } = s.view();
    const report = { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] };
    const made = await s.call(WORKER, "report_progress", { claim, proposal: { revision, evidence: [{ label: "check", ref: "ran it" }], report } });
    assert.equal(made.ok, true, JSON.stringify(made));
    return made.proposal as string;
  };
  const seen = [{ label: "seen", ref: "mine" }];
  const meanwhile: ReadonlyArray<
    [name: string, has: "offer" | "claim" | "proposal", call: (s: Engine, ids: Ids) => Promise<unknown>, change: (s: Engine, ids: Ids) => unknown]
  > = [
    [
      "release_task declines an offer that the owner withdraws meanwhile",
      "offer",
      (s, { offer }) => s.call(WORKER, "release_task", { offer }),
      (s, { offer }) => s.parts.workClaims.withdrawOffer(offer),
    ],
    [
      "release_task gives back a claim that the owner ends meanwhile",
      "claim",
      (s, { claim }) => s.call(WORKER, "release_task", { claim, reason: "Not mine to do." }),
      (s, { claim }) => s.parts.workClaims.revokeClaim(claim),
    ],
    [
      "the owner ends a claim whose task is cancelled meanwhile",
      "claim",
      (s, { claim }) => s.parts.workClaims.ownerRevokes(claim),
      (s, { edit }) => s.parts.workingState.update({ ...edit()[0], status: "cancelled" }, edit()[1]),
    ],
    [
      "the owner withdraws an offer whose task is edited meanwhile",
      "offer",
      (s, { offer }) => s.parts.workClaims.ownerWithdraws(offer),
      (s, { edit }) => s.parts.workingState.update({ ...edit()[0], title: "One, again" }, edit()[1]),
    ],
    [
      "the owner names another worker for a task that is claimed meanwhile",
      "offer",
      async (s, { task }) => {
        await s.parts.workClaims.readForTask(task, OTHER);
        return s.parts.teamRuns.setAgent(task, OTHER);
      },
      (s, { task, offer }) => s.call(WORKER, "claim_task", { task, offer }),
    ],
    [
      "the owner sets a task to Done, and its worker proposes it as done meanwhile",
      "claim",
      (s, { edit }) => s.parts.workClaims.editTask({ ...edit()[0], status: "done", evidence: seen }, edit()[1]),
      (s, { claim }) => proposes(s, claim),
    ],
    [
      "the engine's pass finds a claim lapsing, which the owner ends meanwhile",
      "claim",
      (s) => s.parts.sweep(),
      (s, { claim }) => s.parts.workClaims.revokeClaim(claim),
    ],
    [
      "the owner confirms a proposal whose task is edited meanwhile",
      "proposal",
      (s, { proposal }) => s.parts.workClaims.confirmProposal(proposal, s.view().proposal?.shown),
      (s, { edit }) => s.parts.workingState.update({ ...edit()[0], title: "One, again" }, edit()[1]),
    ],
  ];
  for (const [name, has, call, change] of meanwhile)
    test(`what changes while a call waits for its reading is decided on as if it had changed before the call: ${name}`, async (t) => {
      quickStore(t, () => {});
      const now = Date.now;
      t.mock.method(Date, "now", () => now() + clock.ahead);
      let during: (() => unknown) | null = null;
      beginLooks(t, async () => {
        const does = during;
        during = null;
        await does?.();
      });
      const ends: unknown[] = [];
      for (const when of ["before", "during"] as const) {
        const s = await setup(folder(t, "ac-team-meanwhile-"), {
          also: [{ key: "task-2", agent: WORKER, after: [] }],
          limits: { claimsPerSession: 1, lapseAfterMs: MINUTE, offerExpiresAfterMs: MINUTE },
        });
        const { task, offer } = s.view();
        const claim = has === "offer" ? "" : await s.claim();
        const proposal = has === "proposal" ? await proposes(s, claim) : "";
        await s.settled();
        // The owner looked once already: what a first look finds is shown, and isn't what is asked here.
        if (proposal) await s.parts.workClaims.confirmProposal(proposal, s.view().proposal?.shown);
        const edit = (): [Record<string, unknown>, number] => {
          const { schema, revision, createdAt, updatedAt, ...one } = s.parts.workingState.task(task)! as unknown as Record<string, unknown>;
          return [one, revision as number];
        };
        const ids: Ids = { task, offer: offer!.id, claim, proposal, edit };
        if (name.includes("lapsing")) clock.ahead += MINUTE + 1000;
        // The revision the owner's page had, and what it sends: read before anything changes.
        const sent = edit();
        const asked = { ...ids, edit: () => sent };
        if (when === "before") await change(s, ids);
        else during = () => change(s, ids);
        const said = await call(s, asked).then(
          (answer) => (({ ok, state, status, code, reason, error }) => ({ ok, state, status, code, reason, error }))((answer ?? {}) as Record<string, unknown>),
          (error) => String((error as Error).message),
        );
        assert.equal(during, null, `${when}: the call waited for a look`);
        await s.settled();
        const rows = (sql: string) => (s.parts.db.prepare(sql).all() as Array<{ said: string }>).map((r) => r.said).join(" ");
        ends.push({
          said,
          tasks: rows("SELECT json_extract(t.body, '$.status') AS said FROM team_run_tasks rt JOIN work_tasks t ON t.id = rt.task ORDER BY rt.position"),
          offers: rows(
            "SELECT o.state AS said FROM work_offers o JOIN team_run_tasks rt ON rt.task = o.task ORDER BY rt.position, o.created_at, o.state = 'pending'",
          ),
          claims: rows("SELECT state || ':' || coalesce(reason, '') AS said FROM work_claims ORDER BY id"),
          proposals: rows("SELECT state || ':' || coalesce(reason, '') AS said FROM work_proposals ORDER BY id"),
        });
        await s.stop();
      }
      assert.deepEqual(ends[1], ends[0]);
      if (name.includes("proposes it as done"))
        assert.deepEqual([(ends[1] as { tasks: string }).tasks, (ends[1] as { proposals: string }).proposals], ["open open", "pending:"]);
    });

  test("what changes while the rule's attempt looks at the folders is decided on in its transaction: a claim the owner ends meanwhile completes nothing", async (t) => {
    quickStore(t, () => {});
    let during: (() => unknown) | null = null;
    beginLooks(t, async () => {
      const does = during;
      during = null;
      await does?.();
    });
    const s = await setup(folder(t, "ac-team-attempt-meanwhile-"), { second: "after" });
    const claim = await turnOn(s, 0, "one.txt");
    const proposal = await proposes(s, claim);
    await s.settled();
    const designation = (s.parts.db.prepare("SELECT id FROM work_designations WHERE session = ? AND state = 'live'").get(REVIEWER) as { id: string }).id;
    const taken = await s.call(REVIEWER, "review_task", { designation, proposal });
    await s.settled();
    // The approval has the engine attempt the completion: its look at the folders is the next one.
    const verdict = await s.call(REVIEWER, "review_task", { review: taken.review, verdict: "approved", findings: [], summary: "Fine." });
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    during = () => s.parts.workClaims.revokeClaim(claim);
    await s.settled();
    assert.equal(during, null, "the attempt looked");
    const claimed = s.parts.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(claim) as { state: string };
    assert.deepEqual([s.view(0).status, claimed.state, s.view(1).offer], ["open", "revoked", null]);
    await s.stop();
  });

  test("where nothing could be read before a session's claim or offer ends, the offer of its next task alone waits, and is made right after", async (t) => {
    quickStore(t, () => {});
    const looks = failingLooks(t);
    const now = Date.now;
    t.mock.method(Date, "now", () => now() + clock.ahead);
    // The look fails; or the end is found due by another transaction than the engine's pass, which reads nothing first.
    for (const failed of [true, false]) {
      const s = await setup(folder(t, "ac-team-end-later-"), {
        also: [{ key: "task-2", agent: WORKER, after: [] }],
        limits: { claimsPerSession: 1, lapseAfterMs: MINUTE, offerExpiresAfterMs: MINUTE },
      });
      const states = afterCommits(s, true);
      if (failed) {
        looks.fails = 1;
        await s.call(WORKER, "release_task", { offer: s.view().offer!.id });
      } else {
        clock.ahead += MINUTE + 1000;
        s.parts.workClaims.sweep();
      }
      const ended = failed ? "declined" : "expired";
      assert.deepEqual(states, ["open/pending/ open//", `open/${ended}/ open//`], `failed: ${failed}`);
      await s.settled();
      assert.deepEqual(states.slice(2), [`open/${ended}/ open/pending/`], `failed: ${failed}`);
      await s.stop();
    }
  });
}

test("where the look at the next session's folder fails as a task is completed, its offer alone waits: made right after on a look of its own, or by the next pass after a stop", async (t) => {
  quickStore(t, () => {});
  const fails = { left: 0 };
  const made = TeamBaselines.prototype as unknown as { take(folder: string, key: string): Promise<unknown> };
  const { take } = made;
  t.mock.method(made, "take", async function (this: typeof made, folder: string, key: string) {
    if (!key.endsWith("tree") || fails.left <= 0) return take.call(this, folder, key);
    fails.left--;
    throw new Error("the folder's state couldn't be taken");
  });
  for (const stops of [false, true]) {
    const s = await setup(folder(t, "ac-team-held-back-"), { second: "after", tree: true, repository: "project", where: { [OTHER]: "../tree" } });
    const states = afterCommits(s);
    // The look made with the completion fails there: once, or every time until the engine stops.
    const first = () => {
      fails.left = stops ? Number.POSITIVE_INFINITY : 1;
    };
    assert.deepEqual(await does(s, 0, "one.txt", first), ["done", []], `stops: ${stops}`);
    if (stops) {
      // The task is completed all the same, and nothing is offered on a look that wasn't made.
      assert.deepEqual([states, s.view(1).offer, s.view(1).waits], [["open:1 open:0", "done:1 open:0"], null, "folder-unread"]);
      await s.stop();
      fails.left = 0;
      s.start();
      await s.settled();
      s.parts.workClaims.sweep();
      await s.settled();
    } else assert.deepEqual(states, ["open:1 open:0", "done:1 open:0", "done:1 open:1"]);
    assert.equal(s.view(1).offer?.state, "pending", `stops: ${stops}`);
    assert.deepEqual(await does(s, 1, "../tree/two.txt"), ["done", []], `stops: ${stops}`);
    await s.stop();
  }
});

test("what is deleted where the next task's session is, while the finished task's own folder is looked at, isn't about the next task", async (t) => {
  let s: Awaited<ReturnType<typeof setup>> | undefined;
  const { lookAt } = TeamBaselines.prototype;
  t.mock.method(TeamBaselines.prototype, "lookAt", async function (this: TeamBaselines, task: string) {
    if (s && task === s.view(0).task && existsSync(join(s.project, "../tree/old-1.txt"))) s.delete("../tree/old-1.txt");
    return lookAt.call(this, task);
  });
  s = await setup(folder(t, "ac-team-next-"), { tree: true, repository: "project", second: "after", where: { [OTHER]: "../tree" } });
  assert.deepEqual(await does(s, 0, "one.txt"), ["done", []]);
  assert.equal(existsSync(join(s.project, "../tree/old-1.txt")), false);
  assert.deepEqual(await does(s, 1, "../tree/two.txt"), ["done", []]);
  await s.stop();
});

test("an offer is never made on an earlier look at its session's folder: not after one that failed, and not while the next is under way", async (t) => {
  quickStore(t, () => {});
  const looks = failingLooks(t);
  let [ahead, held] = [0, Promise.resolve()];
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + ahead);
  beginLooks(t, () => held);
  for (const failed of [true, false]) {
    const s = await setup(folder(t, "ac-team-earlier-"), { second: "after" });
    const { schema, revision, createdAt, updatedAt, ...one } = s.parts.workingState.task(s.view().task)! as unknown as Record<string, unknown>;
    // As for a decision of the owner's that was refused then: nothing was offered on this look.
    await s.parts.workClaims.readWaiting([OTHER]);
    s.delete("old-1.txt");
    let go = () => {};
    let reading: Promise<void> | undefined;
    if (failed) {
      looks.fails = 1;
      await s.parts.workClaims.readWaiting([OTHER]);
    } else {
      ahead += 10 * 60_000;
      held = new Promise((done) => (go = done));
      reading = s.parts.workClaims.readWaiting([OTHER]);
      await wait(20);
    }
    s.parts.workingState.update({ ...one, status: "done", evidence: [{ label: "seen", ref: "mine" }] }, revision as number);
    assert.equal(s.view(1).offer, null, `failed: ${failed}`);
    go();
    await reading;
    await s.settled();
    assert.equal(s.view(1).offer?.state, "pending", `failed: ${failed}`);
    assert.deepEqual(await does(s, 1, "two.txt"), ["done", []], `failed: ${failed}`);
    await s.stop();
  }
});

test("where one of a session's folders takes long to look at, what is deleted in the other meanwhile isn't about the task", async (t) => {
  quickStore(t, () => {});
  let [slow, s] = [0, undefined as Awaited<ReturnType<typeof setup>> | undefined];
  beginLooks(t, async (key) => {
    if (!slow || key.endsWith("tree")) return;
    await wait(150);
    // The second time it is waited for to its end.
    if (slow++ === 2) s!.delete("../tree/old-1.txt");
    await wait(150);
  });
  s = await setup(folder(t, "ac-team-slower-"), { tree: true, repository: "project" });
  const { task } = s.view();
  await s.call(WORKER, "release_task", { offer: s.view().offer!.id });
  s.moves = true;
  s.now.set(WORKER, join(s.project, "..", "tree"));
  const { deps } = s.parts.teamBaselines as unknown as { deps: { waitMs?: number } };
  [slow, deps.waitMs] = [1, 50];
  await s.parts.workClaims.offerAgain(task, s.view().listed!.id);
  await s.settled();
  assert.deepEqual([slow, existsSync(join(s.project, "../tree/old-1.txt")), s.view().offer?.state], [3, false, "pending"]);
  [slow, deps.waitMs] = [0, undefined];
  assert.deepEqual(await does(s, 0, "one.txt"), ["done", []]);
  await s.stop();
});

test("where its client has a session by now counts beside the folder its log names: what is deleted in either is found, while it is offered the task and while it holds it", async (t) => {
  quickStore(t, () => {});
  // Whether the client can tell where the session is at any time, or only as it is listed.
  for (const [moves, held, inTurn, deleted = true] of [
    [true, false, false],
    [true, true, true],
    [false, false, true],
    [false, true, false],
    [true, true, true, false],
  ]) {
    const s = await setup(folder(t, "ac-team-moved-"), { tree: true, repository: "project" });
    const tree = join(s.project, "..", "tree");
    s.moves = moves;
    s.now.set(WORKER, tree);
    // Offered anew, now that its client has it in the linked worktree. Its log still names the project's folder.
    const { task } = s.view();
    await s.call(WORKER, "release_task", { offer: s.view().offer!.id });
    await s.parts.workClaims.offerAgain(task, s.view().listed!.id);
    await s.settled();
    const said = `${moves ? "its client can tell at any time" : "only as it is listed"}, ${held ? "held" : "offered"}, ${inTurn ? "in a turn" : "outside every turn"}`;
    assert.equal(s.view().offer?.state, "pending", said);
    if (held) await s.claim();
    if (inTurn) {
      await s.parts.teamBaselines.beforeHandoff(WORKER);
      s.log(WORKER, "start");
      await s.poll();
    }
    if (deleted) s.delete("../tree/old-1.txt");
    else s.write("../tree/work.txt", "more\n");
    if (inTurn) {
      s.log(WORKER, "end");
      await s.poll();
    }
    // Another session does the task, and changes nothing that needs the owner.
    if (held) s.parts.workClaims.revokeClaim(s.view().claim!.id);
    await s.parts.workClaims.readWaiting([OTHER]);
    s.parts.teamRuns.setAgent(task, OTHER);
    await s.settled();
    const claim = await s.claim();
    await s.baseline(OTHER);
    s.log(OTHER, "start");
    await s.poll();
    s.log(OTHER, "end");
    await s.poll();
    assert.equal(await s.finish(claim), deleted ? "open" : "done", `${said}: ${JSON.stringify(found(s))}`);
    assert.equal(
      s.view().found.some((f) => f.files.some((x) => x.status === "D" && x.path === "old-1.txt")),
      deleted,
      `${said}: ${JSON.stringify(found(s))}`,
    );
    await s.stop();
  }
});

test("every folder a session was seen in since it was offered the task is looked at from then on, wherever it is by now: before a message, at a turn's start and at its end", async (t) => {
  /** Where its client has the worker by now. Its log names the project's folder all the while. */
  const place = (s: Awaited<ReturnType<typeof setup>>, at: "tree" | "other" | null) =>
    at ? s.now.set(WORKER, join(s.project, "..", at)) : s.now.delete(WORKER);
  const begin = async (t: TestContext, looked: readonly string[]) => {
    const s = await setup(folder(t, "ac-team-set-"), { repository: "project", tree: true });
    git(s.project, "worktree", "add", "-q", "--detach", "../other");
    s.moves = true;
    for (const at of looked) assert.equal(await s.parts.teamBaselines.baselineFor(OTHER, join(s.project, "..", at)), true);
    return s;
  };
  const turn = async (s: Awaited<ReturnType<typeof setup>>, during: () => unknown) => {
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    await during();
    s.write("work.txt", "more\n");
    s.log(WORKER, "end");
    await s.poll();
  };
  /** Deletes a file somewhere, and answers with how it is put back. */
  const gone = (s: Awaited<ReturnType<typeof setup>>, path: string) => {
    const said = readFileSync(join(s.project, path));
    s.delete(path);
    return () => writeFileSync(join(s.project, path), said);
  };
  const deleted = (path: string) => `D ${path} deleted`;
  const files = (s: Awaited<ReturnType<typeof setup>>) => found(s).flatMap((f) => f.slice(2));

  // It goes to a second and a third checkout, a file is gone there between two messages, and it returns.
  for (const looked of [["tree", "other"], []]) {
    const s = await begin(t, looked);
    const claim = await s.claim();
    await turn(s, () => {});
    for (const [n, at] of (["tree", "other"] as const).entries()) {
      place(s, at);
      await s.baseline();
      const back = gone(s, `../${at}/old-${n}.txt`);
      await s.baseline();
      back();
    }
    place(s, null);
    assert.equal(await s.finish(claim), "open", `${looked}: ${JSON.stringify(found(s))}`);
    assert.deepEqual(files(s).sort(), [deleted("old-0.txt"), deleted("old-1.txt")]);
    // One never looked at before it was seen there has nothing to be compared with.
    assert.equal(found(s).filter((f) => f[0] === "unassessed").length, looked.length ? 0 : 2, JSON.stringify(found(s)));
    await s.stop();
  }

  // It is in another checkout by its client, or was, while it was offered the task or since; the file is put back once its turn is over.
  for (const when of ["there", "was there", "was there before the claim"]) {
    const s = await begin(t, ["tree", "other"]);
    if (when === "was there before the claim") {
      place(s, "tree");
      await s.baseline();
      place(s, null);
    }
    const claim = await s.claim();
    if (when !== "was there before the claim") place(s, "tree");
    await s.baseline();
    if (when === "was there") place(s, null);
    let back = () => {};
    await turn(s, () => (back = gone(s, "../tree/old-3.txt")));
    back();
    assert.equal(await s.finish(claim), "open", `${when}: ${JSON.stringify(found(s))}`);
    assert.deepEqual(files(s), [deleted("old-3.txt")], when);
    await s.stop();
  }

  // Seen there only by a look for somebody else, in the middle of its turn.
  const s = await begin(t, ["tree"]);
  const claim = await s.claim();
  let back = () => {};
  await turn(s, async () => {
    place(s, "tree");
    await s.parts.teamBaselines.baselineFor(OTHER, join(s.project, "..", "tree"));
    place(s, null);
    back = gone(s, "../tree/old-4.txt");
  });
  back();
  assert.equal(await s.finish(claim), "open", JSON.stringify(found(s)));
  assert.deepEqual(files(s), [deleted("old-4.txt")]);
  await s.stop();

  // Nothing that needs the owner in any of them: the rule completes it.
  const fine = await begin(t, ["tree", "other"]);
  const its = await fine.claim();
  for (const at of ["tree", "other", null] as const) {
    place(fine, at);
    await turn(fine, () => fine.write(join("..", at ?? "project", "work.txt"), "more\n"));
  }
  assert.equal(await fine.finish(its), "done", JSON.stringify(found(fine)));
  await fine.stop();

  // One of them can't be looked at when its turn ends: what was put back since would never be known.
  const u = await begin(t, ["tree"]);
  const kept = await u.claim();
  place(u, "tree");
  await turn(u, () => {});
  place(u, null);
  const { take } = TeamBaselines.prototype as unknown as { take: (folder: string, key: string) => Promise<unknown> };
  const failing = t.mock.method(TeamBaselines.prototype as never, "take", async function (this: unknown, at: string, key: string) {
    if (key.endsWith("tree")) throw new Error("not now");
    return take.call(this, at, key);
  } as never);
  await turn(u, () => {});
  failing.mock.restore();
  assert.equal(await u.finish(kept), "open", JSON.stringify(found(u)));
  assert.deepEqual(files(u), []);
  assert.ok(found(u).some((f) => f[0] === "unassessed"));
  await u.stop();
});

test("what a look in the middle of a turn saw counts for that turn, though it was put back before the turn ended", async (t) => {
  quickStore(t, () => {});
  for (const [path, how] of [
    ["old-1.txt", "D"],
    ["billing/ledger.ts", "M"],
    [".env.local", "M"],
  ] as const) {
    const s = await setup(folder(t, "ac-team-put-back-"), { files: { "billing/ledger.ts": "one\n" } });
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const before = readFileSync(join(s.project, path));
    if (how === "D") s.delete(path);
    else s.write(path, "more\n");
    // Something is handed to another session in the same folder.
    await s.parts.integrations.get("test")!.delivery!.dispatch("other", { id: "m1", text: "Go on." }, { mayWake: false });
    writeFileSync(join(s.project, path), before);
    await wait(3);
    s.log(WORKER, "end");
    await s.poll();
    assert.equal(await s.finish(claim), "open", path);
    const named = s.view().found.map((f) => [f.reason, f.session, f.files.map((x) => `${x.status} ${x.path}`)]);
    assert.deepEqual(named, [["sensitive-change", WORKER, [`${how} ${path}`]]]);
    await s.stop();
  }
});

test("a look that failed is no look: the offer waits for one that is made, and what was deleted before it isn't about the task", async (t) => {
  quickStore(t, () => {});
  const looks = failingLooks(t);
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  for (const fails of [1, 3, Number.POSITIVE_INFINITY]) {
    looks.fails = 0;
    const s = await setup(folder(t, "ac-team-look-fails-"));
    const { workClaims, teamRuns } = s.parts;
    const { task } = s.view();
    // Nobody has to do with the task, and that was seen, when the file goes.
    await s.call(WORKER, "release_task", { offer: s.view().offer!.id });
    await s.baseline();
    s.delete("old-1.txt");
    looks.fails = fails;
    await workClaims.readWaiting([OTHER]);
    teamRuns.setAgent(task, OTHER);
    await s.settled();
    assert.ok(looks.failed <= 4, `${looks.failed} looks were tried, and none in a loop`);
    looks.failed = 0;
    if (fails > 1) assert.deepEqual([s.view().offer?.to, s.view().waits, s.view().listed], [undefined, "folder-unread", null], `${fails}`);
    if (fails === Number.POSITIVE_INFINITY) {
      workClaims.sweep();
      await s.settled();
      assert.equal(s.view().listed, null, "not at once");
      shift += 11 * 60_000;
      workClaims.sweep();
      await s.settled();
      assert.deepEqual([s.view().listed?.reason, s.view().offer?.to], ["folder-unread", undefined], "the owner is shown it, and nothing is offered");
      looks.fails = 0;
    }
    workClaims.sweep();
    await s.settled();
    assert.deepEqual([s.view().offer?.state, s.view().offer?.to, s.view().listed], ["pending", OTHER, null], `${fails}`);
    const claim = await s.claim();
    await s.baseline(OTHER);
    s.log(OTHER, "start");
    await s.poll();
    s.log(OTHER, "end");
    await s.poll();
    assert.deepEqual([await s.finish(claim), found(s).filter((f) => f.some((x) => x?.includes("old-1")))], ["done", []], `${fails}`);
    await s.stop();
  }
});

// Seen in a run of real sessions while the computer was busy: five looks took longer than 5 seconds within half a
// minute. Each wake-up went all the same, its turn was measured late, and its task waited for the owner.
test("the engine's own wake-up is held back while the look before it takes too long, three times in a row at the most", async (t) => {
  const project = folder(t, "ac-team-slow-");
  const db = openDb(":memory:");
  t.after(() => db.close());
  db.prepare("INSERT INTO sessions (key, agent, session_id, cwd, updated_at) VALUES (?, 'test', 'worker', ?, 1)").run(WORKER, project);
  let slow = true;
  let later = 0;
  const looks = new TeamBaselines(db, {
    steady: () => performance.now() + later,
    snapshots: { snapshot: async () => (slow && (await wait(60)), "tree"), keep: () => {}, settled: async () => {} } as never,
    placeNow: (at) => ({ project: "project", folder: at, root: at, repository: null }),
    teamOn: () => true,
    waitMs: 20,
  });
  const sends = async () => {
    assert.equal(looks.unseen(WORKER), false, "nothing is known before a look");
    await looks.beforeHandoff(WORKER);
    // Its client takes half a minute to be ready: what the look said still holds (the fourth independent review).
    later += 30_000;
    return [looks.unseen(WORKER), looks.unseen(WORKER)];
  };
  const held = [true, false];
  const goes = [false, false];
  assert.deepEqual([await sends(), await sends(), await sends(), await sends(), await sends()], [held, held, held, goes, held]);
  slow = false;
  await wait(200);
  assert.deepEqual(await sends(), goes);
  slow = true;
  assert.deepEqual([await sends(), await sends(), await sends(), await sends()], [held, held, held, goes], "a look that was in time begins it anew");
});

test("a message waits for the look only so long, and one finished later never passes for a look from before the turn", async (t) => {
  const project = folder(t, "ac-team-slow-");
  let finish!: () => void;
  const slow = new Promise<void>((done) => (finish = done));
  const kept: string[][] = [];
  const db = openDb(":memory:");
  t.after(() => db.close());
  const looks = new TeamBaselines(db, {
    snapshots: { snapshot: async () => (await slow, "tree"), keep: (_: string, trees: string[]) => void kept.push(trees), settled: async () => {} } as never,
    placeNow: (at) => ({ project: "project", folder: at, root: at, repository: null }),
    teamOn: () => true,
    waitMs: 20,
  });
  const from = Date.now();
  assert.equal(await looks.baselineFor(WORKER, project), false);
  assert.ok(Date.now() - from < 5_000);
  finish();
  await wait(20);
  assert.deepEqual(kept.at(-1), ["tree"], "it was finished after that, for the next turn");
  assert.equal(await looks.baselineFor(WORKER, project), true);
});
