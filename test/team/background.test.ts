// Background monitoring (docs/team-recovery.md, "A wait on a CI check"), rehearsed with test agents and a real engine:
// a holder that waits on its branch's CI is woken once when development coordination's monitor has the result, through
// the wake-up pass and the run's turns, and a result is never more than that. The project is a real repository in a
// temporary folder with settings of its own. GitHub is simulated (test/development-github.ts): nothing here reaches the
// network, and no `gh` is run.
import "./homes.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Runner } from "../../src/development/command.ts";
import { captureDelivery } from "../../src/team-delivery.ts";
import { RESULT_NOTED } from "../../src/team-waits.ts";
import type { AgentTask, OwnWait } from "../../src/working-claims.ts";
import { FakeGithub, fails, type Job, passes } from "../development-github.ts";
import type { Script, TurnContext } from "./agents.ts";
import { SECOND, wakes } from "./checks.ts";
import { type Harness, rehearse } from "./harness.ts";
import { leader, worker } from "./scripts.ts";
import { chainIn, twoStreams } from "./streams.ts";
import { finish, goalToPlan, openTeamSessions, problems, setUpTeam, shown, sideBySide, TEAM_LEADER, type Team, type TeamOptions } from "./team.ts";

const MINUTE = 60_000;
const BRANCH = "work-a";

/** A rehearsal whose engine reads a GitHub that isn't there. */
const rehearsed = (run: (h: Harness, github: FakeGithub) => Promise<void>, checks?: Runner) => {
  const github = new FakeGithub(() => Date.now());
  return rehearse((h) => run(h, github), { development: { sources: [github.source()], run: checks } });
};

/** The rehearsal's project as a repository. Git is given settings of its own: nothing of the owner's is read. */
function repository(h: Harness) {
  const settings = join(h.root, "gitconfig");
  writeFileSync(
    settings,
    "[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n",
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: settings, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const git = (args: string[], cwd = h.project) => {
    const at = `${Math.floor(Date.now() / 1000)} +0000`;
    return execFileSync("git", args, {
      cwd,
      env: { ...env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  };
  const commit = (file: string, text: string, cwd = h.project) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git(["add", "-A"], cwd);
    git(["commit", "-q", "-m", `Write ${file}`], cwd);
    return git(["rev-parse", "HEAD"], cwd);
  };
  git(["init", "-q"]);
  commit("README.md", "# Rehearsal\n");
  return {
    commit,
    head: (ref: string) => git(["rev-parse", ref]),
    /** A branch in a linked worktree beside the project, as an agent has one. */
    branch: (ref: string) => {
      const folder = join(h.root, "worktrees", ref);
      git(["worktree", "add", "-q", "-b", ref, folder, "main"]);
      return folder;
    },
  };
}

interface Options {
  /** The minutes the worker says its CI check takes. */
  minutes?: number;
  plan?: TeamOptions["plan"];
  /** It never reports a wait: it says in its note that it waits for the checks, turn after turn, until it is shown their result. */
  inWords?: boolean;
}

/**
 * Team and development coordination on in one project, both as the owner sets them. The worker does task a on a branch
 * of its own: it commits, the commit's checks begin, it registers the branch for the task and reports that it waits.
 */
async function world(h: Harness, github: FakeGithub, { minutes = 180, plan, inWords = false }: Options = {}) {
  const repo = repository(h);
  const { owner } = h;
  // What setUpTeam does, for a project that is its repository: development coordination is for those, and a folder the
  // owner registered is a project of the other kind.
  const project = h.parts.projects.contactPlacement(h.project)?.project;
  assert.equal(project?.kind, "git");
  await owner.settings(project!.id, { mode: "ask", acceptance: "owner-after-review", team: "ask" });
  const sessions = await openTeamSessions(h, { plan });
  const leads = await owner.designate(project!.id, sessions.leader, TEAM_LEADER);
  await owner.designate(project!.id, sessions.reviewer, "reviewer");
  await owner.messagingPolicy({ enabled: true, firstContactApproval: false });
  const team: Team = { ...sessions, project: project!.id, leads };
  const settings = (change: Record<string, unknown>, revision: number) =>
    owner.act("development", "POST", "/api/v1/development/settings", { project: team.project, revision, settings: { github: true, ...change } });
  await settings({ mode: "coordinate", wake: true }, 0);
  owner.phase = "run";
  github.run(repo.head("main"), [passes()], "main");
  let folder = "";
  let n = 0;
  /** The worker's next commit on its branch, and GitHub's run of it. */
  const push = (jobs: Job[]) => github.run(repo.commit("src/a.txt", `${++n}\n`, folder), jobs, BRANCH);
  const runs: Array<ReturnType<typeof push>> = [];
  /** Every wait of its own the worker was shown, turn by turn. */
  const seen: OwnWait[] = [];
  /** What each report that only says so was answered. */
  const told: Array<Record<string, any>> = [];
  const starts = async (turn: TurnContext, task: AgentTask) => {
    folder = repo.branch(BRANCH);
    runs.push(push([{ name: "tests" }]));
    const answer = await turn.call("development", { action: "register", branch: BRANCH, task: task.id });
    assert.ok(answer.ok && answer.result.ok, JSON.stringify(answer.result));
  };
  const does = worker({ sloppyFirst: ["b"], ...(!inWords && { starts: { a: { kind: "ci", minutes, begin: starts } } }) });
  const script: Script = async (turn) => {
    const view = (await turn.call("list_tasks")).result as { tasks?: AgentTask[] };
    for (const t of view.tasks ?? []) {
      const claim = t.claim && "id" in t.claim ? t.claim : null;
      if (claim?.waitingOn) seen.push(claim.waitingOn);
      if (inWords && t.id.endsWith("-a") && (claim ? !claim.proposal && !claim.waitingOn?.checks : t.offer)) {
        const id = claim?.id ?? (await turn.call("claim_task", { task: t.id, offer: t.offer!.id })).result.claim;
        if (!folder) await starts(turn, t);
        const note = "Still waiting for the checks of my branch.";
        told.push((await turn.call("report_progress", { claim: id, progress: "in_progress", note })).result);
        return;
      }
      if (!claim?.waitingOn) continue;
      if (claim.waitingOn.checks?.state !== "failed" || claim.waitingOn.due) continue;
      // A check of its commit failed. It corrects that, and waits again: on the new commit, which it registers first.
      runs.push(push([{ name: "tests" }]));
      const registered = await turn.call("development", { action: "register", branch: BRANCH, task: t.id });
      const waitingOn = { kind: "ci", minutes, note: "The corrected commit's checks." };
      const reported = await turn.call("report_progress", { claim: claim.id, progress: "in_progress", note: "Corrected it.", waitingOn });
      assert.ok(registered.ok && registered.result.ok && reported.ok && reported.result.ok, JSON.stringify([registered.result, reported.result]));
      return;
    }
    await does(turn);
  };
  h.agents.script(team.worker, script);
  return {
    ...{ team, repo, github, push, seen, settings, script, told },
    /** The run of the commit the worker first waited on, and of the one it waits on now. */
    first: () => runs[0]!,
    last: () => runs.at(-1)!,
    /** The run's jobs end now, by GitHub's own clock, as these. */
    ends: (run: ReturnType<typeof push>, jobs: Job[]) =>
      github.now(
        run,
        jobs.map((j) => ({ ...j, to: Math.round((Date.now() - run.at) / 1000) })),
      ),
    /** The engine reads the branches and the checks again, late enough to ask GitHub too. Nothing else runs. */
    reads: async () => {
      h.advance(61_000);
      await h.parts.development.pass();
    },
    /** The same, and then whatever the engine and the agents do because of it. */
    pass: async () => {
      h.advance(61_000);
      await h.parts.development.pass();
      await h.settle({ idleAdvances: 0 });
    },
  };
}

/** The owner's two steps, with no time passing by itself after the second. */
async function begin(h: Harness, team: Team, turnLimit?: number) {
  const { run, card } = await goalToPlan(h, team, { turnLimit });
  await h.owner.approvePlan(card.plan);
  await h.settle({ idleAdvances: 0 });
  return run;
}

/** Lets time pass in the engine, a minute at a time, with its timers run after each. */
async function wait(h: Harness, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    h.advance(MINUTE);
    await h.settle({ idleAdvances: 0 });
  }
}

const turnsOf = (h: Harness, session: string) => h.agents.trace.filter((t) => t.session === session).length;
/** The waits in the ledger: how each ended, and how long before the time its holder gave. */
const waitsOf = (h: Harness) =>
  (h.parts.db.prepare("SELECT kind, how, (until - ended) / 60000 AS early FROM team_waits ORDER BY id").all() as Array<Record<string, unknown>>).map((r) => ({
    ...r,
  }));
/** The wake-ups that left for a wait, by recipient. Each keeps what it was sent for, whatever became of the cause since. */
const sentForWaits = (h: Harness) =>
  (
    h.parts.db
      .prepare(
        `SELECT w.recipient FROM team_wakes w, json_each(w.causes) c
          WHERE w.handed_at IS NOT NULL AND json_extract(c.value, '$.subject') LIKE '%:wait-%' ORDER BY w.handed_at`,
      )
      .all() as Array<{ recipient: string }>
  ).map((w) => w.recipient);
/** What the engine put on record of waits that came due by a result. */
const noted = (h: Harness) =>
  (h.parts.db.prepare("SELECT outcome FROM audit_log WHERE action = ? ORDER BY id").all(RESULT_NOTED) as Array<{ outcome: string }>).map((r) => r.outcome);
const completions = (h: Harness, key: string) =>
  Number(
    (
      h.parts.db.prepare("SELECT count(*) AS n FROM work_events WHERE action = 'proposal-close' AND outcome = 'confirmed' AND task LIKE ?").get(`%-${key}`) as {
        n: number;
      }
    ).n,
  );

test("Team background: a worker that waits on its branch's CI is woken once when the checks pass, long before the time it gave, and the result completes nothing", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    const started = await shown(h, team);
    assert.deepEqual(
      [started.work("a").claim?.state, started.work("a").waits, started.work("a").background?.kind, started.work("b").waits],
      ["active", "background", "ci", "dependency-not-done"],
      "it waits in the background, and what comes after its task waits for the task",
    );
    const before = turnsOf(h, team.worker);

    // The checks run. The engine reads them again and again, and nothing asks the worker for anything.
    for (let i = 0; i < 5; i++) await w.pass();
    assert.deepEqual([turnsOf(h, team.worker), (await shown(h, team)).work("a").waits, noted(h), sentForWaits(h)], [before, "background", [], []]);
    assert.equal(w.seen.length, 0, "it had no turn in which to look");

    // They pass. The engine's next reading finds that. It is evidence about a commit, and decides nothing.
    w.ends(w.first(), [passes()]);
    await w.reads();
    const found = (await shown(h, team)).work("a");
    assert.deepEqual([found.status, found.proposal ?? null, found.claim?.state, completions(h, "a")], ["open", null, "active", 0], "a result is no completion");

    // Its holder is woken for the task through the wake-up pass, sees what the checks came to, and does the task.
    await h.settle({ idleAdvances: 0 });
    const due = w.seen.find((s) => s.due)!;
    assert.deepEqual(
      [due.kind, due.follows, due.checks?.branch, due.checks?.commit, due.checks?.state, due.checks?.passed, due.checks?.failed],
      ["ci", { branch: BRANCH, commit: w.repo.head(BRANCH) }, BRANCH, w.repo.head(BRANCH), "passed", 1, 0],
      "the branch and the exact commit its wait is on, and what that commit's checks came to",
    );
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]], "one wake-up, and the result that caused it is on record");
    assert.ok((await wakes(h, team, team.worker)).includes("work-open answered"));
    const [waited] = waitsOf(h);
    assert.deepEqual([waited!.kind, waited!.how], ["ci", "reported"]);
    assert.ok(Number(waited!.early) > 150, `asked ${waited!.early} minutes before the time it gave`);

    // The run goes on to its end by itself: the dependent tasks follow, each reviewed and completed as always.
    await wait(h, 30);
    assert.deepEqual(problems(await finish(h, team.project)), []);
    assert.deepEqual([completions(h, "a"), sentForWaits(h), noted(h)], [1, [team.worker], ["passed"]]);
  }));

// Seen with real sessions on 2 January 2027: a worker said only in words that it waited for its branch's checks. It was
// asked again every minute, five times, its task was listed as stalled, and nobody would have told it that they passed.
test("Team background: a worker that only says that it waits for its branch's checks is told how to, and is asked once more at the most until they end", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { inWords: true });
    const { team } = w;
    await begin(h, team);
    const commit = w.repo.head(BRANCH);
    for (let i = 0; i < 5; i++) await w.pass();
    // No check of its new commit had been read when it reported first. The next time one runs, and it is told so.
    assert.deepEqual([w.told[0]!.ok, w.told[0]!.checksRunning], [true, undefined]);
    const { says, ...running } = w.told[1]!.checksRunning;
    assert.deepEqual(running, { branch: BRANCH, commit, running: 1 });
    assert.match(says, /waitingOn.*"ci"/);
    const at = await shown(h, team);
    assert.deepEqual([w.told.length, at.work("a").waits, at.work("a").background?.kind, at.work("a").listed], [2, "background", "ci", null]);
    assert.match(at.work("a").background!.note, /^Noted by Agent Connector: /);

    w.ends(w.first(), [passes()]);
    await w.pass();
    assert.deepEqual([sentForWaits(h), noted(h), w.told.length], [[team.worker], ["passed"], 2], "it is woken once, for the result");
    assert.deepEqual([w.seen.at(-1)?.checks?.state, w.seen.at(-1)?.checks?.commit], ["passed", commit]);
    await wait(h, 30);
    assert.deepEqual(problems(await finish(h, team.project)), []);
  }));

test("Team background: a worker that goes on working while its branch's checks run is asked as ever", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { inWords: true });
    const { team } = w;
    let n = 0;
    h.agents.script(team.worker, async (turn) => {
      turn.write("docs/part.md", `part ${++n}\n`);
      await w.script(turn);
    });
    await begin(h, team);
    for (let i = 0; i < 5; i++) await w.pass();
    assert.ok(w.told.length >= 4, `${w.told.length} turns`);
    assert.deepEqual([(await shown(h, team)).work("a").waits, waitsOf(h)], [null, []], "each of its turns changed a file: nothing says that it waits");
  }));

test("Team background: a one-minute wait whose checks pass at once is told at the result, not at the end of its minute", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 1 });
    const { team } = w;
    await begin(h, team);
    const before = turnsOf(h, team.worker);
    const left = () =>
      (h.parts.db.prepare("SELECT how, began, ended, until, until - began AS given FROM team_waits ORDER BY id").all() as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual([left().how, Number(left().given)], [null, MINUTE]);
    // Five seconds later the checks have passed, and the engine reads that. Nothing else asks the worker for anything.
    h.advance(5000);
    w.ends(w.first(), [passes()]);
    await h.parts.development.pass();
    const read = Date.now();
    assert.ok(read < Number(left().until) - 30_000, "read well within its minute");
    await h.settle({ idleAdvances: 0 });
    // Its wake-up goes with the engine's next steps, as any does: not when the minute it gave is over.
    for (let i = 0; i < 3 && turnsOf(h, team.worker) === before; i++) {
      h.advance(1000);
      await h.settle({ idleAdvances: 0 });
    }
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]]);
    const told = left();
    assert.equal(told.how, "reported");
    const times = `began ${told.began}, read ${read}, answered ${told.ended}, until ${told.until}`;
    assert.ok(Number(told.ended) - read <= 10_000 && Number(told.until) - Number(told.ended) >= 30_000, `told at the result, not at the minute: ${times}`);
    await wait(h, 30);
    assert.deepEqual(problems(await finish(h, team.project)), []);
    assert.deepEqual([completions(h, "a"), sentForWaits(h), noted(h)], [1, [team.worker], ["passed"]]);
  }));

test("Team background: a failed check adds no Team wake-up to development coordination's own word, and the wait ends when the corrected commit passes", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    const before = turnsOf(h, team.worker);
    await w.pass();
    assert.equal(turnsOf(h, team.worker), before);

    // The check fails. Development coordination tells the branch's session once, as it always did (ADR 0010).
    w.ends(w.first(), [fails("tests", "adds two numbers")]);
    const wrong = w.repo.head(BRANCH);
    await w.pass();
    assert.equal(turnsOf(h, team.worker), before + 1, "one turn for one failure");
    assert.deepEqual([sentForWaits(h), noted(h)], [[], []], "and none of it Team's");
    const failed = w.seen.at(-1)!;
    assert.deepEqual(
      [failed.due, failed.follows?.commit, failed.checks?.state, failed.checks?.failed, failed.checks?.excused],
      [false, wrong, "failed", 1, 0],
      "its view shows what failed, of the commit it waited on",
    );
    // In that turn it corrected the commit and said that it waits again, on the new one.
    assert.notEqual(w.repo.head(BRANCH), wrong);
    assert.deepEqual(
      waitsOf(h).map((x) => x.how),
      ["replaced", null],
    );
    const during = (await shown(h, team)).work("a");
    assert.deepEqual(
      [during.waits, during.status, during.claim?.state, during.listed],
      ["background", "open", "active", null],
      "nothing is held, ended or listed for it",
    );
    for (let i = 0; i < 3; i++) await w.pass();
    assert.equal(turnsOf(h, team.worker), before + 1, "told once");

    // The new commit's checks pass, and that ends the wait that is on them: it is woken for its task, once.
    assert.deepEqual(sentForWaits(h), []);
    w.ends(w.last(), [passes()]);
    await w.pass();
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]]);
    assert.equal(w.seen.find((s) => s.due)?.checks?.commit, w.repo.head(BRANCH));
    await wait(h, 30);
    const end = await finish(h, team.project);
    assert.deepEqual([end.run?.state, end.run?.reason, end.tasks.map((t) => t.status)], ["ended", "completed", ["done", "done", "done"]]);
    assert.equal(completions(h, "a"), 1);
  }));

// Seen with real sessions on 2 January 2027: in a project with independent workstreams the run refused every message of
// development coordination to its own worker, as of no assignment. The two failed checks were on record, and told nobody.
test("Team background: in a project with independent workstreams a failed check wakes the run's own worker, and that run pays for the turn", () =>
  rehearsed(async (h, github) => {
    const repo = repository(h);
    const { owner } = h;
    const project = h.parts.projects.contactPlacement(h.project)!.project!.id;
    const s = await twoStreams(h, project);
    owner.phase = "setup";
    const settings = { github: true, mode: "coordinate", wake: true };
    await owner.act("development", "POST", "/api/v1/development/settings", { project, revision: 0, settings });
    owner.phase = "run";
    github.run(repo.head("main"), [passes()], "main");
    h.agents.script(s.leadA, leader({ plan: () => chainIn(s.search, ["a"], s.workA, s.seesA) }));
    h.agents.script(s.leadB, leader({ plan: () => chainIn(s.billing, ["x"], s.workB, s.seesB) }));
    const folder = repo.branch(BRANCH);
    let run: ReturnType<FakeGithub["run"]> | undefined;
    const heard: string[] = [];
    h.agents.script(s.workA, async (turn) => {
      const { news } = (await turn.call("development", { action: "status" })).result as { news: Array<{ kind: string }> };
      heard.push(...news.map((n) => n.kind));
      const { tasks } = (await turn.call("list_tasks")).result as { tasks: AgentTask[] };
      for (const t of tasks) {
        if (!t.offer || run) continue;
        const { claim } = (await turn.call("claim_task", { task: t.id, offer: t.offer.id })).result;
        run = github.run(repo.commit("src/a.txt", "1\n", folder), [{ name: "tests" }], BRANCH);
        await turn.call("development", { action: "register", branch: BRANCH, task: t.id });
        await turn.call("report_progress", {
          claim,
          progress: "in_progress",
          note: "The checks run.",
          waitingOn: { kind: "ci", minutes: 180, note: "My commit's." },
        });
      }
    });
    // Billing's worker takes its task and is at work on it.
    h.agents.script(s.workB, async (turn) => void (await turn.call("list_tasks")));
    const [runA, runB] = [await s.start(s.search, "Make search find a.", 30), await s.start(s.billing, "Bill for x.", 30)];
    await h.settle();
    for (const { id } of [runA, runB]) await owner.approvePlan((await owner.plans(id)).card!.plan);
    await h.settle({ idleAdvances: 0 });
    assert.ok(run, "the worker took its task and waits for its checks");
    const used = async () => (await s.runs()).map((r) => [r.id === runA.id ? "search" : "billing", r.turnsUsed]).sort();
    const pass = async () => {
      h.advance(61_000);
      await h.parts.development.pass();
      await h.agents.run({ turns: 5 });
    };
    await pass();
    const [turns, before] = [turnsOf(h, s.workA), new Map((await used()) as Array<[string, number]>)];
    assert.deepEqual(heard, []);

    github.now(run!, [fails("tests", "adds two numbers")]);
    await pass();
    await pass();
    assert.deepEqual([heard, turnsOf(h, s.workA)], [["ci-failed"], turns + 1], "told once, in a turn of its own");
    const after = new Map((await used()) as Array<[string, number]>);
    assert.deepEqual([after.get("search")! - before.get("search")!, after.get("billing")! - before.get("billing")!], [1, 0]);

    // Only news of the run's own project is one of its turns. Anything else, or what names no project, is refused as before.
    const to = { agent: s.workA.split(":")[0]!, sessionId: s.workA.slice(s.workA.indexOf(":") + 1) };
    const bound = (noticeProject?: string) => {
      const place = { where: () => ({ projects: [project], project, folder: h.project, claimedBy: () => false, apart: () => false }) };
      h.parts.db.exec("BEGIN");
      try {
        const from = { kind: "system", component: "development" } as const;
        return (
          captureDelivery(h.parts.db, { from, to, noticeKey: "development:dn-x:first", ...(noticeProject && { noticeProject }) })("m-x", place)?.ok ?? "bound"
        );
      } finally {
        h.parts.db.exec("ROLLBACK");
      }
    };
    assert.deepEqual([bound(project), bound("another project"), bound()], ["bound", false, false]);

    // One that the run can't pay for is not sent, and is there to be read.
    h.parts.db.prepare("UPDATE team_runs SET turn_limit = turns_used WHERE id = ?").run(runA.id);
    run = github.run(repo.commit("src/a.txt", "2\n", folder), [fails("tests", "adds two numbers")], BRANCH);
    await pass();
    await pass();
    assert.equal(turnsOf(h, s.workA), turns + 1);
    assert.deepEqual(
      h.parts.db
        .prepare("SELECT state FROM development_notices WHERE session = ? ORDER BY at")
        .all(s.workA)
        .map((r) => r.state),
      ["seen", "waiting"],
    );
  }));

/** A session that, whenever it is woken, reads what is new to it of its branches: each news once, by kind and class. */
const hears =
  (heard: string[]): Script =>
  async (turn) => {
    const { news } = (await turn.call("development", { action: "status" })).result as { news: Array<{ kind: string; facts: Record<string, unknown> }> };
    heard.push(...news.map((n) => [n.kind, n.facts.class].filter(Boolean).join(" ")));
  };
/** The engine ends and starts again on the same ledger, as main.ts starts one. */
async function restarts(h: Harness) {
  await h.stop();
  await h.start();
  await h.parts.development.recover();
}

test("Team background: a worker that heard of a machine's failure is woken once when the same check then really fails, with restarts in between", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    const [worker, leader]: [string[], string[]] = [[], []];
    h.agents.script(team.worker, hears(worker));
    h.agents.script(team.leader, hears(leader));
    const before = turnsOf(h, team.worker);
    w.ends(w.first(), [{ name: "tests", conclusion: "failure", step: "Set up job" }]);
    await w.pass();
    assert.deepEqual([worker, leader], [["ci-escalated infrastructure"], ["ci-escalated infrastructure"]]);

    // Somebody has the machine do it again. Now it runs, and names what the commit broke.
    await restarts(h);
    github.again(w.first(), [fails("tests", "adds two numbers")]);
    h.advance(10 * MINUTE);
    await w.pass();
    assert.deepEqual([worker, leader], [["ci-escalated infrastructure", "ci-failed regression"], ["ci-escalated infrastructure"]]);
    await restarts(h);
    for (let i = 0; i < 3; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    assert.deepEqual([worker.length, turnsOf(h, team.worker)], [2, before + 2], "one turn for each, however often it is read");
  }));

test("Team background: a failure whose message may not have reached its worker is never sent there again, and the leader is woken for it once", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 600 });
    const { team } = w;
    await begin(h, team);
    const leader: Array<[string, unknown]> = [];
    h.agents.script(team.leader, async (turn) => {
      const { news } = (await turn.call("development", { action: "status" })).result as { news: Array<{ kind: string; notHeardBy?: string }> };
      leader.push(...news.map((n): [string, unknown] => [n.kind, n.notHeardBy]));
    });
    /** The messages of development coordination that the messenger took on for a session, and what it says of each. */
    const messages = (session: string) =>
      (
        h.parts.db
          .prepare("SELECT state FROM agent_messages WHERE to_agent || ':' || to_session = ? AND text LIKE '%development notice%' ORDER BY created_at")
          .all(session) as Array<{ state: string }>
      ).map((m) => m.state);
    const turns = turnsOf(h, team.worker);
    h.agents.faults.onDispatch = (session) => (session === team.worker ? "uncertain" : undefined);
    w.ends(w.first(), [fails("tests", "adds two numbers")]);
    await w.pass();
    await restarts(h);
    for (let i = 0; i < 3; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    assert.deepEqual([messages(team.worker), leader], [["uncertain"], []], "it may still be read");

    for (let i = 0; i < 4; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    await restarts(h);
    for (let i = 0; i < 9; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    assert.deepEqual([messages(team.worker), leader], [["uncertain"], [["ci-failed", team.worker]]]);
    assert.equal(turnsOf(h, team.worker), turns, "the worker had no turn: it never heard of anything");
    assert.deepEqual(h.parts.development.view(team.project).unheard, [], "the leader has heard, so it isn't the owner's to see");
  }));

test("Team background: work handed in whose checks say nothing wakes its leader once, also with restarts, and a result ends it", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    const { task, claim } = (await shown(h, team)).work("a");
    const [worker, leader]: [string[], string[]] = [[], []];
    // It doesn't wait for its checks, and hands its task in. Nobody reviews it.
    h.agents.script(team.reviewer, async () => {});
    h.agents.script(team.leader, hears(leader));
    h.agents.script(team.worker, async (turn) => {
      const { tasks } = (await turn.call("list_tasks")).result as { tasks: AgentTask[] };
      const { revision } = tasks.find((t) => t.id === task)!;
      const proposal = { revision, evidence: [{ label: "branch", ref: BRANCH }] };
      const answer = await turn.call("report_progress", { claim: claim!.id, proposal });
      assert.ok(answer.ok && answer.result.ok, JSON.stringify(answer.result));
    });
    await h.owner.say(team.worker, "Hand it in.");
    await h.settle({ idleAdvances: 0 });
    assert.ok((await shown(h, team)).work("a").proposal);
    h.agents.script(team.worker, hears(worker));

    const silent = () => h.parts.development.view(team.project).silent.map((s) => [s.ref, s.running]);
    for (let i = 0; i < 4; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    await restarts(h);
    assert.deepEqual([leader, silent()], [[], []], "checks take their time");
    for (let i = 0; i < 3; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    assert.deepEqual([leader, silent()], [["ci-silent"], [[BRANCH, 1]]]);
    await restarts(h);
    for (let i = 0; i < 8; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    assert.deepEqual([leader, worker], [["ci-silent"], []], "one word, and none to the worker");

    w.ends(w.first(), [passes()]);
    for (let i = 0; i < 2; i++) {
      h.advance(10 * MINUTE);
      await w.pass();
    }
    assert.deepEqual([leader, silent()], [["ci-silent"], []]);
  }));

test("Team background: the session that asked for an integration is woken once when a restart cuts that short, and nothing starts it again", () => {
  let began = 0;
  const hangs: Runner = (_, { signal }) => {
    began++;
    return new Promise((done) => signal.addEventListener("abort", () => done({ passed: false, exit: null, ms: 1, tail: "" })));
  };
  return rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    await w.settings({ mode: "coordinate", wake: true, checks: [{ id: "test", label: "Tests", command: "npm test", minutes: 5 }] }, 1);
    const [worker, leader]: [string[], string[]] = [[], []];
    let asked = "";
    h.agents.script(team.worker, async (turn) => {
      await turn.call("development", { action: "complete", branch: BRANCH, commit: w.repo.head(BRANCH) });
      const { result } = await turn.call("development", { action: "integrate", branches: [BRANCH] });
      assert.ok(result.ok, JSON.stringify(result));
      asked = result.integration.id;
    });
    await h.owner.say(team.worker, "Try it with the target.");
    await h.settle({ idleAdvances: 0 });
    h.agents.script(team.worker, hears(worker));
    h.agents.script(team.leader, hears(leader));
    while (!began) await new Promise((r) => setTimeout(r, 20));
    const turns = turnsOf(h, team.worker);

    await restarts(h);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 2; i++) {
        h.advance(10 * MINUTE);
        await w.pass();
      }
      assert.deepEqual([worker, leader, turnsOf(h, team.worker)], [["integration-interrupted"], [], turns + 1]);
      await restarts(h);
    }
    const { integrations } = h.parts.development.view(team.project);
    assert.deepEqual([integrations.map((i) => [i.id, i.state]), began], [[[asked, "interrupted"]], 1]);
  }, hangs);
});

test("Team background: what the checks say follows the task: to the leader while nobody holds it, then to its next holder, which takes the branch over", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    const [earlier, leader, next]: [string[], string[], string[]] = [[], [], []];
    /** What the next holder's list_tasks named, and what register answered each session. */
    const named: unknown[] = [];
    const registered: Array<[string, unknown]> = [];
    const registers = async (turn: Parameters<Script>[0], who: string, task: string) => {
      const { result } = await turn.call("development", { action: "register", branch: BRANCH, task });
      registered.push([who, result.ok ? result.branch.session : result.reason]);
    };
    const other = h.agents.open("test-routed", SECOND, { workspace: h.project, title: "Second worker", script: async () => {} });
    await h.tick();
    await begin(h, team);
    const { task, claim } = (await shown(h, team)).work("a");
    h.agents.script(team.worker, async (turn) => {
      await turn.call("release_task", { claim: claim!.id, reason: "It can't go on with this." });
    });
    await h.owner.say(team.worker, "Give the task back.");
    await h.settle({ idleAdvances: 0 });
    h.agents.script(team.worker, hears(earlier));
    h.agents.script(team.leader, hears(leader));

    // Its checks fail while nobody holds the task. Read again, and by another run of the engine: the leader hears of it once.
    w.ends(w.first(), [fails("tests", "adds two numbers")]);
    await w.pass();
    await restarts(h);
    h.advance(10 * MINUTE);
    for (let i = 0; i < 2; i++) await w.pass();
    assert.deepEqual([earlier, leader], [[], ["ci-failed regression"]]);

    // Another session takes the task. It is told of the same failure, is named the branch, and takes it over.
    h.agents.script(other, async (turn) => {
      const view = (await turn.call("list_tasks")).result as { tasks: AgentTask[]; development?: { toTakeOver?: unknown } };
      const offer = view.tasks.find((t) => t.id === task)?.offer;
      if (offer) await turn.call("claim_task", { task, offer: offer.id });
      if (view.development?.toTakeOver) {
        named.push(view.development.toTakeOver);
        await registers(turn, "next", task);
      }
      await hears(next)(turn);
    });
    await h.owner.setAgent(task, other);
    await h.settle({ idleAdvances: 0 });
    assert.equal((await shown(h, team)).work("a").claim?.session, other);
    await restarts(h);
    h.advance(10 * MINUTE);
    for (let i = 0; i < 2; i++) await w.pass();
    assert.deepEqual([next, named, registered], [["ci-failed regression"], [[{ branch: BRANCH, task }]], [["next", other]]]);

    // The earlier one comes late, and is refused. The next result is the new holder's alone.
    h.agents.script(team.worker, async (turn) => {
      await registers(turn, "earlier", task);
      await hears(earlier)(turn);
    });
    await h.owner.say(team.worker, "Go on.");
    await h.settle({ idleAdvances: 0 });
    assert.deepEqual(registered.at(-1), ["earlier", "This session doesn't hold that task."]);
    w.push([fails("tests", "adds three numbers")]);
    h.advance(10 * MINUTE);
    await w.pass();
    assert.deepEqual([earlier, leader, next], [[], ["ci-failed regression"], ["ci-failed regression", "ci-failed regression"]]);
  }));

test("Team background: a result that comes after the task changed hands wakes nobody for it and completes nothing", () =>
  rehearsed(async (h, github) => {
    let other = "";
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    // A second worker, which says of the same task that it waits on CI too, with no branch of its own registered for it.
    const takesOver = worker({ starts: { a: { kind: "ci", minutes: 20 } } });
    other = h.agents.open("test-routed", SECOND, { workspace: h.project, title: "Second worker", script: takesOver });
    await h.tick();
    await begin(h, team);
    const held = (await shown(h, team)).work("a");
    assert.equal(held.waits, "background");

    // The worker gives its task back while the checks still run. The wait ends with its claim.
    h.agents.script(team.worker, async (turn) => {
      await turn.call("release_task", { claim: held.claim!.id, reason: "It can't go on with this." });
    });
    await h.owner.say(team.worker, "Give the task back.");
    await h.settle({ idleAdvances: 0 });
    h.agents.script(team.worker, w.script);
    assert.deepEqual(
      waitsOf(h).map((x) => x.how),
      ["claim-ended"],
    );
    const turns = turnsOf(h, team.worker);

    // The owner names another session for it, which takes it and waits on a check of its own.
    await h.owner.setAgent(held.task, other);
    await h.settle({ idleAdvances: 0 });
    const taken = (await shown(h, team)).work("a");
    assert.deepEqual([taken.claim?.session, taken.waits, taken.background?.kind], [other, "background", "ci"]);
    const theirs = turnsOf(h, other);

    // Now the first worker's checks pass. They are of its branch: not the new holder's result, and nobody's wait.
    w.ends(w.first(), [passes()]);
    for (let i = 0; i < 3; i++) await w.pass();
    assert.deepEqual(
      [sentForWaits(h), noted(h), turnsOf(h, team.worker), turnsOf(h, other)],
      [[], [], turns, theirs],
      "nobody is woken: not the session that gave the task back, and not the one that holds it now",
    );
    const still = (await shown(h, team)).work("a");
    assert.deepEqual([still.status, still.waits, completions(h, "a")], ["open", "background", 0], "and nothing is completed by it");

    // The new holder is asked at the time it gave, and does the task.
    await wait(h, 20);
    assert.deepEqual([sentForWaits(h), noted(h)], [[other], []], "by the time, not by another session's result");
    await wait(h, 30);
    assert.deepEqual([completions(h, "a"), (await shown(h, team)).work("a").completed !== null], [1, true], "done once, by who holds it");
    const holders = h.parts.db.prepare("SELECT session FROM work_claims WHERE task = ? AND state = 'completed'").all(held.task) as Array<{ session: string }>;
    assert.deepEqual(
      holders.map((c) => c.session),
      [other],
    );
  }));

test("Team background: a result that came while the engine was down is told after the restart, once, however often it is read again", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    await w.pass();
    const before = turnsOf(h, team.worker);

    // The engine stops in the middle of the wait. The checks pass while it is down.
    await h.stop();
    w.ends(w.first(), [passes()]);
    h.advance(10 * MINUTE);
    await h.start();
    await h.parts.development.recover();
    const back = (await shown(h, team)).work("a");
    assert.deepEqual(
      [back.claim?.state, back.background?.kind, turnsOf(h, team.worker)],
      ["active", "ci", before],
      "the wait is in the ledger, and nothing was told yet",
    );

    await w.pass();
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]]);
    // The same result, read again and again, and the engine started once more: nothing is told a second time.
    for (let i = 0; i < 3; i++) await w.pass();
    await h.stop();
    await h.start();
    await h.parts.development.recover();
    for (let i = 0; i < 3; i++) await w.pass();
    await wait(h, 30);
    assert.deepEqual([sentForWaits(h), noted(h), completions(h, "a")], [[team.worker], ["passed"], 1]);
    const claims = h.parts.db.prepare("SELECT count(*) AS n FROM work_claims WHERE task LIKE '%-a'").get() as { n: number };
    assert.equal(Number(claims.n), 1, "nothing was started a second time");
    assert.deepEqual(problems(await finish(h, team.project)), []);
  }));

test("Team background: a result wakes nobody in a paused run, and is told when the owner resumes it", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    const run = await begin(h, team);
    await w.pass();
    const before = turnsOf(h, team.worker);
    await h.owner.pauseRun(run.id);
    w.ends(w.first(), [passes()]);
    for (let i = 0; i < 3; i++) await w.pass();
    assert.deepEqual([turnsOf(h, team.worker), sentForWaits(h)], [before, []], "a paused run starts no turn");
    assert.equal((await wakes(h, team, team.worker)).at(-1), "work-open paused", "and the owner is shown why it waits");
    await h.owner.resumeRun(run.id);
    await h.settle({ idleAdvances: 0 });
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]]);
  }));

test("Team background: a wake-up for a result costs a turn of the run, and with none left it waits with that reason", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    const run = await begin(h, team);
    await w.pass();
    const before = turnsOf(h, team.worker);
    const used = (await shown(h, team)).run.turnsUsed;
    // The owner leaves the run no further turn.
    await h.owner.limitRun(run.id, used);
    w.ends(w.first(), [passes()]);
    for (let i = 0; i < 3; i++) await w.pass();
    const at = await shown(h, team);
    assert.deepEqual([turnsOf(h, team.worker), sentForWaits(h), at.run.turnsUsed, at.run.state], [before, [], used, "running"]);
    assert.equal((await wakes(h, team, team.worker)).at(-1), "work-open turn-limit");
    await h.owner.limitRun(run.id, used + 40);
    await h.settle({ idleAdvances: 0 });
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]]);
    assert.equal((await shown(h, team)).run.turnsUsed > used, true, "the wake-up was counted");
  }));

test("Team background: where the owner doesn't let findings wake sessions, a wait on CI is the time its holder gave, as before", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 20 });
    const { team } = w;
    await begin(h, team);
    await w.pass();
    const before = turnsOf(h, team.worker);
    // The owner turns waking off while the checks run. They pass, and that is read: it starts nobody's turn.
    h.owner.phase = "setup";
    await w.settings({ mode: "coordinate", wake: false }, 1);
    h.owner.phase = "run";
    w.ends(w.first(), [passes()]);
    for (let i = 0; i < 5; i++) await w.pass();
    const during = (await shown(h, team)).work("a");
    assert.deepEqual([turnsOf(h, team.worker), during.waits, sentForWaits(h), noted(h)], [before, "background", [], []]);
    // The time it gave comes: it is asked, as for any wait.
    await wait(h, 20);
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], []], "woken by the time, and no result is on record as the cause");
    assert.equal(w.seen.find((s) => s.due)?.checks, undefined, "and its view shows it none");
    await wait(h, 30);
    assert.deepEqual(problems(await finish(h, team.project)), []);
  }));

test("Team background: a run of the same commit for another branch ends no wait, and the waiting branch's own run does", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    await w.pass();
    const before = turnsOf(h, team.worker);
    // The worker's own run still goes. Somebody's other branch is at the very same commit, and its run passes.
    const sibling = github.run(w.first().commit, [{ name: "tests" }], "sibling");
    await w.pass();
    w.ends(sibling, [passes()]);
    for (let i = 0; i < 3; i++) await w.pass();
    const during = (await shown(h, team)).work("a");
    assert.deepEqual(
      [sentForWaits(h), noted(h), turnsOf(h, team.worker), during.waits],
      [[], [], before, "background"],
      "what was run for another branch says nothing of this one, whatever commit they share",
    );
    // Its own run passes: that is the result its wait is on, and what it is shown counts that run alone.
    w.ends(w.first(), [passes()]);
    await w.pass();
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]]);
    const due = w.seen.find((s) => s.due)!;
    assert.deepEqual([due.checks?.branch, due.checks?.state, due.checks?.passed], [BRANCH, "passed", 1], "one check passed: its own");
  }));

test("Team background: a second run of the same check that passes first wakes nobody while the first run goes, and the holder is woken once when both have passed", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 180 });
    const { team } = w;
    await begin(h, team);
    await w.pass();
    const before = turnsOf(h, team.worker);
    const second = github.run(w.first().commit, [{ name: "tests" }], BRANCH);
    await w.pass();
    w.ends(second, [passes()]);
    for (let i = 0; i < 3; i++) await w.pass();
    assert.deepEqual(
      [sentForWaits(h), noted(h), turnsOf(h, team.worker), (await shown(h, team)).work("a").waits],
      [[], [], before, "background"],
      "one of the two still goes: no turn is used",
    );
    w.ends(w.first(), [passes()]);
    await w.pass();
    assert.deepEqual([sentForWaits(h), noted(h)], [[team.worker], ["passed"]]);
    const due = w.seen.find((s) => s.due)!;
    assert.deepEqual([due.checks?.state, due.checks?.passed, due.checks?.failed], ["passed", 2, 0]);
  }));

test("Team background: with the CI service turned off during a wait, the holder is asked at its time and told why it is shown no result", () =>
  rehearsed(async (h, github) => {
    const w = await world(h, github, { minutes: 15 });
    const { team } = w;
    await begin(h, team);
    await w.pass();
    const before = turnsOf(h, team.worker);
    // The owner stops following GitHub alone: findings may still wake sessions. The checks pass, and nobody reads that.
    h.owner.phase = "setup";
    await w.settings({ mode: "coordinate", wake: true, github: false }, 1);
    h.owner.phase = "run";
    w.ends(w.first(), [passes()]);
    const asked = github.calls.length;
    for (let i = 0; i < 3; i++) await w.pass();
    assert.deepEqual([turnsOf(h, team.worker), sentForWaits(h), noted(h)], [before, [], []], "nothing is told of what nobody may read");
    // The time it gave comes. It is asked once, as for any wait, and its view says why there is no result to show.
    await wait(h, 15);
    assert.deepEqual([sentForWaits(h), noted(h), github.calls.length], [[team.worker], [], asked], "one wake-up, no result on record, and GitHub wasn't asked");
    const due = w.seen.find((s) => s.due)!;
    assert.deepEqual(
      [due.follows?.branch, due.checks, due.checksUnknown],
      [BRANCH, undefined, "source-off"],
      "not checks that still run: checks nobody reads here now",
    );
  }));

for (const [kind, held] of [
  ["tests", true],
  ["ci", false],
] as const)
  test(`Team background: a worker that waits on ${kind} is ${held ? "offered no further task until that is due" : "offered independent work meanwhile"}`, () =>
    rehearse(async (h) => {
      let other = "";
      // a and x wait for nothing. c comes after x, so it becomes Ready while a's worker waits. b is the same for the other worker.
      const team = await setUpTeam(h, {
        firstContactApproval: false,
        plan: (goal, sessions) => {
          const plan = sideBySide(goal, sessions.reviewer, { a: sessions.worker, x: other, c: sessions.worker });
          return { ...plan, tasks: plan.tasks.map((t) => (t.key === "c" ? { ...t, dependencies: ["x"] } : t)) };
        },
      });
      h.agents.script(team.worker, worker({ starts: { a: { kind, minutes: 45 } } }));
      other = h.agents.open("test-routed", SECOND, { workspace: h.project, title: "Second worker", script: worker() });
      await h.tick();
      await begin(h, team);
      await wait(h, 20);
      const { work } = await shown(h, team);
      assert.deepEqual([work("a").waits, work("a").status, work("x").status], ["background", "open", "done"], "what doesn't depend on it went on");
      const offers = () => Number((h.parts.db.prepare("SELECT count(*) AS n FROM work_offers WHERE task = ?").get(work("c").task) as { n: number }).n);
      if (held) {
        // Its test run is in its own folder, and nothing can see what that touches: the engine starts no other work of its there.
        assert.deepEqual([work("c").status, work("c").phase, work("c").waits, work("c").listed, offers()], ["open", "waiting", "room", null, 0]);
      } else assert.equal(work("c").status, "done", "a check that runs elsewhere holds nothing back");
      // Due: its task is asked for, and what waited for room is offered. Everything is done, with nothing for the owner to do.
      await wait(h, 60);
      assert.deepEqual(problems(await finish(h, team.project)), []);
      assert.equal(offers(), 1, "offered once");
    }));
