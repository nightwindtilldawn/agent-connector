// What was decided about a task since the checkpoint isn't decided for the ledger that comes back (src/deployment/tasks.ts):
// who does it, who reviews it, which part of the project it is given to, and what is the owner's to confirm. The runs,
// plans, offers, claims and reviews here are the application's own, on both sides of the restoration.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { ScopeRequest } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { MIGRATIONS } from "../src/migrations.ts";
import { Projects } from "../src/messaging/projects.ts";
import { copyLedger } from "../src/deployment/checkpoint.ts";
import { reconcile } from "../src/deployment/reconcile.ts";
import { ending } from "./development-repo.ts";
import { HOUR, LEAD, OUT, P1, P2, REV, REV2, setup, task, TEAM_LEADER, W1, W2 } from "./team-work-setup.ts";
import { tempDir } from "./temp-dir.ts";

type World = ReturnType<typeof setup>;
/** Does `before`, makes a checkpoint, does `since`, and goes back to it: the application as it runs on that. */
async function goesBack<T>(test: { after(fn: () => void): void }, before: (s: World) => Promise<T>, since: (s: World, made: T) => unknown) {
  const t = ending(test);
  const at = tempDir(t, "ac-tasks-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  t.after(() => {
    if (db.isOpen) db.close();
  });
  const s = setup({ db });
  const made = await before(s);
  await copyLedger(file("ledger.db"), file("then.db"));
  await copyLedger(file("ledger.db"), file("before.db"));
  await since(s, made);
  await s.claims.teamSettled();
  await copyLedger(file("ledger.db"), file("now.db"));
  const clock = s.clock();
  db.close();
  reconcile(file("then.db"), file("now.db"), clock);
  const run = async (name: string) => {
    const back = openDb(file(name));
    t.after(() => back.close());
    const r = setup({ db: back });
    r.pass(Math.max(0, clock - r.clock()) + HOUR);
    r.runs.resumeAll();
    await r.claims.teamSettled();
    assert.deepEqual(back.prepare("PRAGMA foreign_key_check").all(), []);
    return r;
  };
  /** The application on what each ledger was before the restoration. */
  const sides = async () => [await run("before.db"), await run("now.db")] as const;
  return { r: await run("then.db"), made, sides };
}
const names = (r: World, id: string) => r.rows("SELECT agent, reviewer FROM team_run_tasks WHERE task = ?", id).map((x) => Object.values(x))[0];
const revisions = (r: World, id: string) => [r.ws.task(id)!.revision, r.rows("SELECT max(revision) AS n FROM work_task_history WHERE task = ?", id)[0].n];
const needs = (r: World, id: string) => r.rows("SELECT needs_owner FROM team_run_tasks WHERE task = ?", id)[0].needs_owner;
const parse = [task("parse")];

/** The owner opens a task that was set aside, as the page does. */
function open(r: World, id: string) {
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = r.ws.task(id)!;
  assert.equal(body.status, "blocked");
  assert.match(body.blocker ?? "", /^Who may do this has changed since the checkpoint/, "it says why");
  return r.ws.update({ ...body, status: "open", blocker: null }, revision).revision;
}
const begins = async (r: World, who: string, id: string) => {
  const answer = await r.call(who, "claim_task", { task: id });
  return answer.ok ? answer.state : answer.code;
};

for (const mode of ["ask", "allow"]) {
  const where = `where sessions ${mode === "ask" ? "ask first" : "begin without asking"}`;
  test(`a task that names another worker since is begun by nobody without the owner, ${where}`, async (t) => {
    const { r, made } = await goesBack(
      t,
      (s) => s.begin(parse, { mode }),
      (s, { ids }) => s.runs.setAgent(ids.parse!, W2),
    );
    const id = made.ids.parse!;
    assert.deepEqual(names(r, id), [W2, REV], "nobody else is let in, not even the one from then");
    assert.equal(r.pendingOffer(id), undefined, "an offer would let it begin without asking");
    assert.deepEqual(revisions(r, id), [2, 2], "it is another revision than the approved one, and in its history");
    assert.deepEqual([await begins(r, W1, id), await begins(r, OUT, id)], ["reserved", "reserved"]);
    assert.equal(await begins(r, W2, id), mode === "ask" ? "pending-approval" : "not-ready");
    assert.equal(r.rows("SELECT count(*) AS n FROM audit_log WHERE subject = ? AND reason LIKE 'A restoration%'", id)[0]!.n, 1);
    if (mode === "ask") return;
    const listed = r.claims.runTasks(made.run)[0]!;
    assert.deepEqual([listed.listed?.reason, listed.can.includes("edit-task")], ["task-blocked", true], "the owner reads that it waits, and what opens it");
    r.runs.approveTask(id, open(r, id));
    await r.claims.teamSettled();
    await r.offerAgain(made.run, id);
    await r.claims.teamSettled();
    assert.equal(r.pendingOffer(id)!.session, W2, "as after any change of an offered task");
  });

  test(`a task that was released since is reserved again, and one that nobody was named for keeps its new name, ${where}`, async (t) => {
    const { r, made } = await goesBack(
      t,
      (s) => s.begin([task("parse"), task("store", { agent: null })], { mode }),
      (s, { ids }) => {
        s.runs.setAgent(ids.parse!, null);
        s.runs.setAgent(ids.store!, W2);
      },
    );
    for (const [id, who] of [
      [made.ids.parse!, W1],
      [made.ids.store!, W2],
    ] as const) {
      assert.deepEqual(names(r, id), [who, REV]);
      assert.equal(r.pendingOffer(id), undefined, "a name isn't an offer");
      assert.equal(await begins(r, OUT, id), "reserved", "who could only then, or only now");
      assert.equal(await begins(r, who, id), mode === "ask" ? "pending-approval" : "active", "what this session could do both then and now");
    }
  });

  // What reserves a task is a row of its own, which can go although the task stays.
  const plain = (s: World, ...ids: string[]) => s.ws.create(ids.map((id) => ({ id, title: id, objective: "O", acceptance: ["It works"], project: s.P })));
  const adopt = (s: World, run: string, claim: string | null = null, agent: string | null = W2) =>
    s.runs.adoptTask(run, "outside", { revision: 1, claim }, { agent, reviewer: REV });
  const setting = (s: World) => s.claims.setSettings(s.P, { mode, team: "ask", offers: "designated" });
  const cases: Array<[string, then: (s: World) => Promise<string>, since: (s: World, run: string) => unknown, left?: "as it was"]> = [
    ["taken into a run since", async (s) => (await s.begin(parse, { mode })).run, (s, run) => adopt(s, run)],
    [
      "taken into a run since, whose offer of it was withdrawn",
      async (s) => (await s.begin(parse, { mode })).run,
      async (s, run) => {
        adopt(s, run);
        await s.claims.teamSettled();
        await s.claims.withdrawOffer(s.pendingOffer("outside")!.id);
        await s.claims.teamSettled();
        assert.equal(s.pendingOffer("outside"), undefined, "its name in the run reserves it still");
      },
    ],
    [
      "taken since into a run that was begun since",
      async (s) => {
        setting(s);
        return "";
      },
      async (s) => adopt(s, (await s.begin(parse, { mode })).run),
    ],
    ["taken into a run since, without a worker", async (s) => (await s.begin(parse, { mode })).run, (s, run) => adopt(s, run, null, null), "as it was"],
    [
      "taken into a run since that has ended",
      async (s) => (await s.begin(parse, { mode })).run,
      (s, run) => {
        adopt(s, run);
        s.runs.stop(run);
      },
      "as it was",
    ],
    [
      "of a run then that was stopped since",
      async (s) => {
        const { run } = await s.begin(parse, { mode });
        adopt(s, run);
        return run;
      },
      (s, run) => s.runs.stop(run),
    ],
    [
      "offered since",
      async (s) => {
        setting(s);
        return "";
      },
      (s) => s.claims.offer("outside", 1, W2),
    ],
    [
      "begun since",
      async (s) => {
        setting(s);
        return "";
      },
      (s) => holds(s, W2),
    ],
    [
      "nothing was decided about",
      async (s) => {
        setting(s);
        return "";
      },
      () => {},
      "as it was",
    ],
  ];
  for (const [what, then, since, left] of cases)
    test(`a task is no freer than before: ${what}, ${where}`, async (t) => {
      const { r } = await goesBack(
        t,
        async (s) => {
          plain(s, "outside", "other");
          return then(s);
        },
        since,
      );
      assert.deepEqual(revisions(r, "other"), [1, 1], "and no other one is touched");
      if (left || mode === "ask") {
        assert.deepEqual([r.ws.task("outside")!.status, revisions(r, "outside")], ["open", [1, 1]]);
        assert.equal(await begins(r, OUT, "outside"), mode === "ask" ? "pending-approval" : "active", "as anybody could both times, or only with the owner");
        return;
      }
      for (const who of [OUT, W2]) assert.equal(await begins(r, who, "outside"), "not-ready", who);
      assert.deepEqual(revisions(r, "outside"), [2, 2]);
      assert.equal(open(r, "outside"), 3);
      assert.equal(await begins(r, OUT, "outside"), "active", "once the owner opened it");
    });
}
/** Somebody has begun the task, with the owner's word where that is needed. */
async function holds(s: World, who: string, id = "outside"): Promise<string> {
  const answer = await s.call(who, "claim_task", { task: id });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  if (answer.claim) return answer.claim;
  return (await s.claims.decideRequest(answer.request, true)).claim!;
}

// It isn't enough that somebody is named for it afterwards: it has to be who could begin it then, and who can now.
type Step = (s: World, id: string, run: string) => unknown;
const offers =
  (who: string): Step =>
  (s, id) =>
    s.claims.offer(id, s.ws.task(id)!.revision, who);
const takesBack: Step = (s, id) => s.claims.withdrawOffer(s.pendingOffer(id)!.id);
const namesIt =
  (who: string | null): Step =>
  (s, id) =>
    s.runs.setAgent(id, who);
const begun =
  (who: string): Step =>
  (s, id) =>
    holds(s, who, id);
const lets: Step = async (s, id) => {
  const { id: claim, session } = s.rows("SELECT id, session FROM work_claims WHERE task = ? AND state = 'active'", id)[0]! as Record<"id" | "session", string>;
  const answer = await s.call(session, "release_task", { claim, reason: "Somebody else should." });
  assert.equal(answer.ok, true, JSON.stringify(answer));
};
const teamOff: Step = (s) => s.claims.setSettings(s.P, { team: "off" });
const second = (s: World) => new Projects(s.db).placeUncached(P2)!.project!.id;
const secondToo: Step = (s) => s.claims.setSettings(second(s), { mode: "allow", team: "ask" });
const moves: Step = (s, id) => {
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.ws.task(id)!;
  s.ws.update({ ...body, project: second(s) }, revision);
};
for (const [what, agent, then, since, by] of [
  ["offered to one then, and another is named since", null, [offers(W1)], [takesBack, namesIt(W2)], null],
  ["one is named then, and it is offered to another since", W1, [], [namesIt(null), offers(W2)], null],
  ["begun by one then, and another is named since", null, [begun(W1)], [lets, namesIt(W2)], null],
  ["one is named then, and another has begun it since", W1, [], [namesIt(null), begun(W2)], null],
  ["begun by one then, who let it go since", null, [begun(W1)], [lets], null],
  ["one is named then, and Team is off since", W1, [], [teamOff], null],
  ["one is named then, and it is in another project since, where the name doesn't count", W1, [secondToo], [moves], null],
  ["offered to one then, who is named since", null, [offers(W1)], [takesBack, namesIt(W1)], W1],
  ["begun by one then, who is named since", null, [begun(W1)], [lets, namesIt(W1)], W1],
  ["one is named then, and began it and let it go since", W1, [], [begun(W1), lets], W1],
  ["offered to one all the time", null, [offers(W1)], [], W1],
] as const)
  test(`a task goes to nobody else than then and now: ${what}`, async (t) => {
    const { r, made } = await goesBack(
      t,
      async (s) => {
        const { run, ids } = await s.begin([task("x", { agent })], { mode: "allow" });
        await s.claims.teamSettled();
        for (const step of then) await step(s, ids.x!, run);
        return { run, id: ids.x! };
      },
      async (s, { run, id }) => {
        for (const step of since) await step(s, id, run);
      },
    );
    const others = [OUT, W1, W2].filter((who) => who !== by);
    if (r.ws.task(made.id)!.project === r.P)
      for (const who of others) assert.match(await begins(r, who, made.id), by ? /^reserved$/ : /^(not-ready|reserved)$/, who);
    if (by) assert.equal(await begins(r, by, made.id), "active");
    else assert.match(r.ws.task(made.id)!.blocker ?? "", /^Who may do this has changed since/);
  });

// All of them, and not only the ones above: whose a task is then, times whose it is now, in a run or not. The application
// itself says of each of the three ledgers who may begin the task at once, and who may when its holder lets it go.
for (const mode of ["ask", "allow"] as const)
  test(`whoever may begin a task after a restoration could then and can now, where sessions ${mode === "ask" ? "ask first" : "begin without asking"}`, async (t) => {
    const states = [
      "out free",
      "in free",
      ...["W1", "W2"].flatMap((who) => ["out offered", "out begun", "in offered", "in begun", "in named", "in both"].map((how) => `${how} ${who}`)),
    ];
    const session: Record<string, string> = { W1, W2 };
    // Two sessions that differ by nothing: whoever had it then is the first. Where they ask first, only what a run plans
    // is begun at once.
    const pairs = states
      .filter((then) => !then.endsWith("W2") && (mode === "allow" || then.startsWith("in")))
      .flatMap((then) => states.filter((now) => !(then.startsWith("in") && now.startsWith("out"))).map((now) => ({ then, now })));
    const ids = pairs.map((_, i) => `t${i}`);
    const MONTH = 30 * 24 * HOUR;
    /** From one of these states into another, by what the owner and the sessions can do. */
    const turn = async (s: World, run: string, id: string, from: string, to: string) => {
      if (from === to) return;
      s.pass(61_000); // for how much a session may write in a minute
      if (s.pendingOffer(id)) await takesBack(s, id, run);
      if (s.rows("SELECT 1 FROM work_claims WHERE task = ? AND state = 'active'", id).length) await lets(s, id, run);
      const [was, [place, how, who]] = [from.split(" "), to.split(" ") as [string, string, string]];
      if (was[0] === "in" && ["named", "both"].includes(was[1]!)) s.runs.setAgent(id, null);
      if (place === "in" && was[0] === "out") s.runs.adoptTask(run, id, { revision: s.ws.task(id)!.revision, claim: null }, { agent: null, reviewer: REV });
      if (how === "named" || how === "both") s.runs.setAgent(id, session[who]!);
      if (how === "offered") await offers(session[who]!)(s, id, run);
      if (how === "begun" || how === "both") {
        s.pass(61_000);
        await holds(s, session[who]!, id);
      }
    };
    const { r, sides } = await goesBack(
      t,
      async (s) => {
        s.claims.setSettings(s.P, {
          ...{ mode, team: "ask", offers: "designated" },
          limits: { claimsPerSession: 50, pendingRequestsPerSession: 50, lapseAfterMs: MONTH, offerExpiresAfterMs: MONTH, requestExpiresAfterMs: MONTH },
        });
        const { run } = await s.begin(parse, { mode });
        s.ws.create(ids.map((id) => ({ id, title: id, objective: "O", acceptance: ["It works"], project: s.P })));
        for (const [i, { then }] of pairs.entries()) await turn(s, run, ids[i]!, "out free", then);
        return run;
      },
      async (s, run) => {
        for (const [i, { then, now }] of pairs.entries()) await turn(s, run, ids[i]!, then, now);
      },
    );
    const everybody = [OUT, W1, W2];
    /** Who gets it at once. If a stranger does, everybody. Otherwise it is one session's, or nobody's. */
    const may = async (w: World, id: string): Promise<string[]> => {
      w.pass(61_000);
      const [stranger, ...named] = everybody;
      const gets = async (who: string) => {
        const offer = w.pendingOffer(id);
        const answer = await w.call(who, "claim_task", { task: id, ...(offer?.session === who && { offer: offer.id }) });
        return answer.ok && answer.state === "active";
      };
      if (await gets(stranger!)) return everybody;
      for (const who of named) if (await gets(who)) return [who];
      return [];
    };
    const reading = async (w: World, id: string) => {
      const holder = w.rows("SELECT session FROM work_claims WHERE task = ? AND state = 'active'", id)[0]?.session as string | undefined;
      if (!holder) return { first: await may(w, id), next: null };
      w.pass(61_000);
      await lets(w, id, "");
      await w.claims.teamSettled();
      return { first: [holder], next: await may(w, id) };
    };
    const [before, now] = await sides();
    const wrong: string[] = [];
    let [could, still] = [0, 0];
    for (const [i, pair] of pairs.entries()) {
      const id = ids[i]!;
      const [a, b, after] = [await reading(before, id), await reading(now, id), await reading(r, id)];
      const more = [a, b].some(
        (side) => after.first.some((who) => !side.first.includes(who)) || after.next?.some((who) => !(side.next ?? side.first).includes(who)),
      );
      const less = pair.then === pair.now && JSON.stringify(after) !== JSON.stringify(b);
      if (pair.then === pair.now) {
        could += +(b.first.length > 0);
        still += +(after.first.length > 0);
      }
      if (more || less) wrong.push(`${pair.then} -> ${pair.now}: ${JSON.stringify([a, b, after])}`);
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual([could, still], mode === "ask" ? [3, 3] : [8, 8], "what didn't change is still somebody's to begin, or their work");
  });

test("a ledger from before runs, or before offers, leaves no task free either that is somebody's now", async (t) => {
  const first = MIGRATIONS.find((m) => /CREATE TABLE work_claims\b/.test(String(m.up)))!.version;
  // The last version without each table, and the first with it. Every version between has been tried once, too.
  const made = ["work_offers", "work_task_scopes", "team_run_tasks"].map(
    (name) => MIGRATIONS.find((m) => new RegExp(`CREATE TABLE ${name}\\b`).test(String(m.up)))!.version,
  );
  const versions = [...new Set([first, ...made.flatMap((v) => [v - 1, v]), MIGRATIONS.at(-1)!.version - 1])];
  const at = tempDir(t, "ac-tasks-");
  const ids = ["offered", "begun", "named", "nobody"];
  for (const version of versions) {
    const [then, now] = [join(at, `then-${version}.db`), join(at, `now-${version}.db`)];
    const old = openDb(
      then,
      MIGRATIONS.filter((m) => m.version <= version),
    );
    const projects = new Projects(old);
    projects.register(P1);
    const project = projects.placeUncached(P1)!.project!.id;
    old.prepare("INSERT INTO work_project_settings (project, mode, acceptance, limits, updated_at) VALUES (?, 'allow', 'owner', '{}', 1)").run(project);
    for (const id of ids) {
      const body = {
        title: id,
        objective: "O",
        acceptance: ["It works"],
        assignee: null,
        dependencies: [],
        status: "open",
        blocker: null,
        evidence: [],
        project,
      };
      old.prepare("INSERT INTO work_tasks (id, schema, body, revision, created_at, updated_at) VALUES (?, 'task/2', ?, 1, 1, 1)").run(id, JSON.stringify(body));
      old.prepare("INSERT INTO work_task_history (task, revision, at, schema, body) VALUES (?, 1, 1, 'task/2', ?)").run(id, JSON.stringify(body));
    }
    old.close();
    await copyLedger(then, now);
    const db = openDb(now);
    const s = setup({ db });
    assert.equal(s.P, project);
    s.claims.setSettings(project, { mode: "allow", team: "ask" });
    await s.claims.offer("offered", 1, W1);
    await holds(s, W1, "begun");
    const { run } = await s.begin(parse, { mode: "allow" });
    s.runs.adoptTask(run, "named", { revision: 1, claim: null }, { agent: W1, reviewer: REV });
    await s.claims.teamSettled();
    const clock = s.clock();
    db.close();
    reconcile(then, now, clock);
    const back = openDb(then);
    const r = setup({ db: back });
    const states = [];
    for (const id of ids) states.push([await begins(r, W2, id), ...revisions(r, id)].join(" "));
    assert.deepEqual(states, ["not-ready 2 2", "not-ready 2 2", "not-ready 2 2", "active 1 1"], `version ${version}`);
    back.close();
  }
});

test("who had begun a task then and still has it goes on, and nobody begins it after them without the owner", async (t) => {
  const { r, made } = await goesBack(
    t,
    async (s) => {
      const { run } = await s.begin(parse, { mode: "allow" });
      s.ws.create([{ id: "outside", title: "T", objective: "O", acceptance: ["It works"], project: s.P }]);
      return { run, claim: await holds(s, W2) };
    },
    (s, { run, claim }) => s.runs.adoptTask(run, "outside", { revision: 1, claim }, { reviewer: REV }),
  );
  assert.deepEqual(
    r.rows("SELECT id, state FROM work_claims WHERE task = 'outside'").map((x) => Object.values(x)),
    [[made.claim, "active"]],
  );
  assert.equal((await r.call(W2, "report_progress", { claim: made.claim, note: "Nearly there." })).ok, true);
  assert.equal((await r.call(W2, "release_task", { claim: made.claim, reason: "Somebody else should." })).ok, true);
  assert.equal(await begins(r, OUT, "outside"), "not-ready");
});

test("a task that nothing was decided about keeps its approval, its offer and its revision", async (t) => {
  const { r, made } = await goesBack(
    t,
    (s) => s.begin([task("parse"), task("store"), task("done")]),
    async (s, { ids }) => {
      s.runs.setAgent(ids.store, W2);
      const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...done } = s.ws.task(ids.done)!;
      s.ws.update({ ...done, status: "cancelled" }, revision);
      s.runs.setReviewer(ids.done, REV2);
    },
  );
  assert.deepEqual(revisions(r, made.ids.parse), [1, 1]);
  assert.equal(r.pendingOffer(made.ids.parse).session, W1);
  assert.deepEqual([revisions(r, made.ids.done), needs(r, made.ids.done)], [[2, 2], "[]"], "nor is a finished one left to anybody");
});

for (const [what, tasks, since, left] of [
  ["another reviewer since", parse, (s: World, id: string) => s.runs.setReviewer(id, REV2), [REV2, '["owner"]']],
  ["no reviewer since", parse, (s: World, id: string) => s.runs.setReviewer(id, null), [REV, "[]"]],
  ["a reviewer since, and none then", [task("parse", { reviewer: null })], (s: World, id: string) => s.runs.setReviewer(id, REV2), [REV2, "[]"]],
  [
    "the review completes it since, and only the owner then",
    [task("parse", { ownerOnly: true })],
    (s: World, id: string, run: string) => s.clear(run, id, "plan"),
    [REV, '["owner"]'],
  ],
] as const)
  test(`work goes on, and completes only by who could complete it then: ${what}`, async (t) => {
    const { r, made } = await goesBack(
      t,
      async (s) => {
        const begun = await s.begin([...tasks]);
        return { ...begun, claim: await s.accept(W1, begun.ids.parse) };
      },
      (s, { ids, run }) => since(s, ids.parse, run),
    );
    const id = made.ids.parse;
    assert.deepEqual([names(r, id)![1], needs(r, id)], left);
    assert.deepEqual(revisions(r, id), [1, 1], "nothing about its work changed");
    const proposal = await r.propose(W1, id, made.claim);
    const other = left[0] === REV ? REV2 : REV;
    assert.equal((await r.review(other, proposal)).ok, false);
    assert.equal((await r.review(left[0], proposal)).ok, true);
    await r.claims.teamSettled();
    const byOwner = left[1] !== "[]";
    assert.equal(r.ws.task(id)!.status, byOwner ? "open" : "done");
    if (!byOwner) return;
    r.clear(made.run, id, "owner");
    await r.claims.teamSettled();
    assert.equal(r.ws.task(id)!.status, "done", "the owner can leave it to the review again");
  });

test("which part of a project a task is given to: given to others since, or again since, it is given to nobody", async (t) => {
  const apply = (s: World, r: Omit<ScopeRequest, "project">) => s.claims.applyScope(s.claims.previewScope({ project: s.P, ...r } as ScopeRequest).token);
  const give = (s: World, scope: string) => apply(s, { kind: "delegate", scope, task: "t" } as never);
  const cases: Array<[string, then: (s: World) => unknown, since: (s: World) => unknown, left: string, changed: 0 | 1]> = [
    ["the workstream then, the whole project since", (s) => give(s, "one"), (s) => give(s, ""), "one 1", 1],
    ["the whole project then, the workstream since", () => {}, (s) => give(s, "one"), "one 1", 1],
    [
      "a workstream that was made since",
      () => {},
      async (s) => {
        s.db
          .prepare(
            "INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES ('new', ?, 'New', 2, 'active', 1, 1, 1)",
          )
          .run(s.P);
        await give(s, "new");
      },
      "new 1",
      1,
    ],
    ["another workstream since", (s) => give(s, "one"), (s) => give(s, "two"), "one 1", 1],
    [
      "taken from the workstream then, given again since",
      async (s) => {
        await give(s, "one");
        await apply(s, { kind: "suspend", scope: "one" } as never);
      },
      (s) => give(s, "one"),
      "one 1",
      1,
    ],
    ["taken from the workstream since", (s) => give(s, "one"), (s) => apply(s, { kind: "suspend", scope: "one" } as never), "one 1", 0],
    ["nothing since", (s) => give(s, "one"), () => {}, "one 0", 0],
    [
      "there and back since",
      (s) => give(s, "one"),
      async (s) => {
        await give(s, "");
        await give(s, "one");
      },
      "one 0",
      0,
    ],
    [
      "another task of that id since",
      (s) => give(s, "one"),
      async (s) => {
        s.db.exec("DELETE FROM work_tasks WHERE id = 't'");
        put(s);
        await give(s, "one");
      },
      "one 1",
      1,
    ],
  ];
  const put = (s: World) => s.ws.create([{ id: "t", title: "T", objective: "O", acceptance: ["It works"], project: s.P }]);
  for (const [what, then, since, left, changed] of cases) {
    const reach: Record<string, string> = {};
    let latest = 0;
    const { r } = await goesBack(
      t,
      async (s) => {
        s.claims.setSettings(s.P, { mode: "ask", team: "ask" });
        const stream = s.db.prepare(
          "INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 1, 1, 1)",
        );
        stream.run("one", s.P, "One", 0);
        stream.run("two", s.P, "Two", 1);
        put(s);
        reach[""] = (await s.claims.designate(s.P, LEAD, TEAM_LEADER)).designation;
        await then(s);
      },
      async (s) => {
        await since(s);
        latest = s.ws.task("t")!.revision;
      },
    );
    assert.deepEqual(
      r.rows("SELECT scope, suspended FROM work_task_scopes WHERE task = 't'").map((x) => Object.values(x).join(" ")),
      [left],
      what,
    );
    const last = r.rows(
      "SELECT s.version, t.revision, d.revision AS noted, h.revision AS kept FROM work_task_scopes s JOIN work_tasks t ON t.id = s.task LEFT JOIN work_delegations d ON d.generation = s.generation AND d.version = s.version LEFT JOIN work_task_history h ON h.task = t.id AND h.revision = t.revision WHERE s.task = 't'",
    )[0];
    assert.deepEqual([last.noted, last.kept], [last.revision, last.revision], `${what}: its history has no gap`);
    // Like every change of it by the owner: what was approved or allowed for the revision before doesn't cover this one.
    assert.equal(last.revision, latest + changed, `${what}: its revision`);
    if (left === "one 0") continue;
    assert.equal(r.claims.reaches(reach[""]!, "t"), false, `${what}: the project's leader`);
    await give(r, "");
    assert.equal(r.claims.reaches(reach[""]!, "t"), true, `${what}: until the owner gives it`);
  }
});

test("a workstream that was hidden from agents then, or is now, is hidden, and its words are the ones from then", async (t) => {
  const { r } = await goesBack(
    t,
    async (s) => {
      const stream = s.db.prepare(
        "INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 1, 1, 1)",
      );
      s.claims.setSettings(s.P, { mode: "ask", team: "ask" });
      let n = 0;
      for (const id of ["never", "since", "then", "both"]) stream.run(id, s.P, id, n++);
      s.plans.describeWorkstream("then", { purpose: "Before", hideFromAgents: true });
      s.plans.describeWorkstream("both", { purpose: "Before" });
    },
    (s) => {
      s.plans.describeWorkstream("since", { purpose: "After", hideFromAgents: true });
      s.plans.describeWorkstream("then", { purpose: "After", hideFromAgents: false });
      s.plans.describeWorkstream("both", { purpose: "After", hideFromAgents: true });
      s.db
        .prepare(
          "INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES ('new', ?, 'new', 9, 'active', 1, 1, 1)",
        )
        .run(s.P);
      s.plans.describeWorkstream("new", { hideFromAgents: true });
    },
  );
  assert.deepEqual(
    r.plans.planning(r.P).map((w) => w.id),
    ["never"],
  );
  assert.deepEqual(
    r.plans
      .workstreams(r.P)
      .map((w) => `${w.id} ${w.purpose}`)
      .sort(),
    ["both Before", "never ", "since ", "then Before"],
  );
});

test("a run that the owner had paused then is paused, and one that is paused now stays so", async (t) => {
  for (const then of [true, false]) {
    const { r, made } = await goesBack(
      t,
      async (s) => {
        const begun = await s.begin(parse);
        if (then) s.runs.pause(begun.run);
        return begun;
      },
      (s, { run }) => (then ? s.runs.resume(run) : s.runs.pause(run)),
    );
    assert.equal(r.runs.run(made.run)!.state, "paused", "also after the owner lets Team go on");
    assert.equal(r.runs.resume(made.run).state, "running");
  }
});

test("a session that has a part in another run by now isn't named again in the one it was taken from", async (t) => {
  const { r, made } = await goesBack(
    t,
    async (s) => {
      s.claims.setSettings(s.P, { mode: "ask", team: "ask" });
      s.runs.setExecution(s.P, "workstreams", 0);
      const stream = s.db.prepare(
        "INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 1, 1, 1)",
      );
      const target = (scope: string) => s.runs.execution(s.P).targets.find((x) => x.scope === scope)!;
      const made: Record<string, string> = {};
      for (const [scope, lead] of [
        ["one", LEAD],
        ["two", OUT],
      ] as const) {
        stream.run(scope, s.P, scope, lead === LEAD ? 0 : 1);
        const grant = { kind: "grant", project: s.P, scope, role: TEAM_LEADER, session: lead, epoch: target(scope).epoch } as ScopeRequest;
        await s.claims.applyScope(s.claims.previewScope(grant).token);
        const { designation, epoch } = target(scope);
        const run = s.runs.start(s.P, { goal: scope, leader: designation, scope, epoch }).id;
        const plan = { schema: "plan/1", workstream: { existing: scope }, tasks: [task("work", { agent: scope === "one" ? W1 : null, reviewer: null })] };
        const answer = await s.call(lead, "propose_plan", { run, designation, plan });
        assert.equal(answer.ok, true, JSON.stringify(answer));
        const waiting = s.plans.waitingFor(run)!;
        await s.claims.readWaiting(s.plans.named(waiting.id));
        s.plans.approve(waiting.id, waiting.revision);
        made[scope] = s.rows("SELECT task FROM team_run_tasks WHERE run = ?", run)[0].task;
      }
      return made;
    },
    (s, tasks) => {
      s.runs.setAgent(tasks.one!, null);
      s.runs.setAgent(tasks.two!, W1);
    },
  );
  assert.deepEqual([names(r, made.one!)![0], names(r, made.two!)![0]], [null, W1], "the ledger lets a session have a part in one run");
  // An approved plan gives its tasks to the workstream, which is their second revision.
  assert.deepEqual(
    [revisions(r, made.one!), revisions(r, made.two!)],
    [
      [3, 3],
      [3, 3],
    ],
    "and both wait for the owner",
  );
});
