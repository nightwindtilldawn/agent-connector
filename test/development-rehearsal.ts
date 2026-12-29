// The acceptance rehearsal of development coordination (docs/development-coordination.md): three agents work at once on a
// small application, two of them on the same lines. A fourth session leads. What they did is integrated, deployed and
// taken back. It goes from one step to the next as an owner would live through it, and `at` is called between them:
// the test restarts the engine there, and the pictures of the page are taken there (experiments/development/pictures.mjs).
//
// The engine is the real one with its server, its ledger and its routes (test/team/harness.ts). The agents are test agents
// that reach it only through the relay and their tools, and are woken only by it. The repository, the worktrees, the checks and the
// installation with its processes are real, in temporary folders. GitHub is simulated: what it says of a commit is what the
// application's own check says there.
import { Harness, ROUTED, STEADY } from "./team/harness.ts";
import { TEAM_LEADER } from "./team/team.ts";
import assert from "node:assert/strict";
import { execFileSync, fork, spawnSync } from "node:child_process";
import { join } from "node:path";
import type { OperationRequestView } from "../src/api-types.ts";
import { carryOut, recover } from "../src/deployment/carry.ts";
import { type RecordedRun, recordRun } from "../src/deployment/engine.ts";
import { approveThroughEngine } from "../src/deployment/host.ts";
import { DeploymentsPage } from "../src/deployment/page.ts";
import { planDeployment, planRestoration } from "../src/deployment/plan.ts";
import type { Deployment, DeploymentsView, Plan, PlanBody, PlanView } from "../src/deployment/types.ts";
import type { DevelopmentView, NoticeView } from "../src/development/types.ts";
import { application, version } from "./deployment-app.ts";
import { FakeGithub } from "./development-github.ts";
import { ending, type Files, Repo } from "./development-repo.ts";
import { tempDir } from "./temp-dir.ts";
import type { Script, ToolAnswer, TurnContext } from "./team/agents.ts";

// Node's test runner does nothing inside another one. The application's own check is a test run too, started here and by the engine.
delete process.env.NODE_TEST_CONTEXT;

const queue = (limit: number, tries: number) => `// How many messages wait, and how often each is tried.
export const LIMIT = ${limit};
export const TRIES = ${tries};
export const waiting = (asked) => Math.min(asked, LIMIT) * TRIES;
`;
const history = (kept: number, latest: string) => `// How many finished messages are kept.
export const KEPT = ${kept};
export const latest = (all) => ${latest};
`;
const CHECK = `import assert from "node:assert/strict";
import { test } from "node:test";
import { KEPT, latest } from "./src/history.mjs";
import { waiting } from "./src/queue.mjs";
test("the history keeps its order", () => assert.deepEqual(latest([3, 1, 2]), [3, 1, 2]));
test("memory stays within its budget", () => assert.ok(waiting(1000) + KEPT <= 100, String(waiting(1000) + KEPT)));
`;
const FILES: Files = { ...version(1), "src/queue.mjs": queue(10, 1), "src/history.mjs": history(5, "all.slice(-KEPT)"), "check.test.mjs": CHECK };
const RUN_CHECK = "node --test check.test.mjs";

/** Every step, in order. The engine is started again after each of them. */
export const STEPS = [
  "set-up",
  "early-conflict",
  "conflict-settled",
  "ci-failed",
  "corrected",
  "ci-verified",
  "integration-cut-short",
  "integration-failed",
  "integration-passed",
  "deployment-planned",
  "deployment-cut-short",
  "deployment-undone",
  "deployed",
  "version-failed",
  "restoration-planned",
  "restored",
  "back-to-the-start",
] as const;
export type Step = (typeof STEPS)[number];

export interface Rehearsal {
  h: Harness;
  repo: Repo;
  project: string;
  app: ReturnType<typeof application>;
  /** Every notice each session got, in order. */
  told: Map<string, NoticeView[]>;
  sessions: { alpha: string; beta: string; gamma: string; lead: string };
  deploy: { page: DeploymentsPage; starts: () => Promise<void> };
  github: FakeGithub;
  /** Called when the owner is asked to approve something, before they decide. */
  asked: () => Promise<void>;
  view(): Promise<DevelopmentView>;
  /** One pass of the engine, late enough for it to read the checks too, and whatever turns that starts. */
  pass(): Promise<void>;
  restart(): Promise<void>;
}

export async function openRehearsal(t: { after(fn: () => void): void }, options: { webDir?: string; port?: number } = {}): Promise<Rehearsal> {
  const scope = ending(t);
  const repo = new Repo(scope, FILES);
  const github = new FakeGithub();
  // The installation is a clone of its own: the agents' worktrees belong to the project's checkout.
  const folder = join(tempDir(scope, "ac-installed-"), "app");
  repo.git(["clone", "-q", repo.path, folder]);
  repo.git(["checkout", "-q", "--detach", "main"], folder);
  const app = application(scope, repo, folder);
  await app.host.start();
  // What an engine does at its start and end with its history. The small application's own doesn't.
  let run: RecordedRun | undefined;
  scope.after(() => run?.history?.close());
  const starts = async () => {
    run?.stopped();
    run?.history?.close();
    run = await recordRun(app.dataDir, folder);
  };
  await starts();
  const page = new DeploymentsPage(() => run, app.dataDir, folder);
  const h = await Harness.open({
    ...{ start: Date.now(), workMs: 1000, ...options },
    development: { sources: [github.source()] },
    deployments: page,
  });
  const told: Rehearsal["told"] = new Map();
  const project = repo.path;
  const r: Rehearsal = {
    ...{ h, repo, project, app, told, github, asked: async () => {}, deploy: { page, starts } },
    sessions: { alpha: `${STEADY.id}:alpha`, beta: `${ROUTED.id}:beta`, gamma: `${STEADY.id}:gamma`, lead: `${ROUTED.id}:lead` },
    view: () => h.owner.read(`/api/v1/development?project=${encodeURIComponent(project)}`),
    pass: async () => {
      h.advance(61_000);
      await h.parts.development.pass();
      await h.agents.run();
      await h.tick();
    },
    restart: async () => {
      await h.stop();
      await h.start();
      await h.parts.development.recover();
    },
  };
  return r;
}

export async function rehearse(r: Rehearsal, at: (step: Step) => Promise<void>): Promise<void> {
  const { h, repo, project, sessions, told, github } = r;
  const { owner } = h;
  const head = (ref: string) => repo.head(ref);
  const kinds = (session: string) => (told.get(session) ?? []).map((n) => n.kind);
  const branchOf = async (ref: string) => (await r.view()).branches.find((b) => b.ref === ref)!;

  /** GitHub's answer for the last commit of a branch, once it was pushed. */
  const pushed = (ref: string, cwd: string) => {
    const said = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "check.test.mjs"], { cwd, encoding: "utf8" });
    github.run(head(ref), [{ name: "tests", conclusion: said.status === 0 ? "success" : "failure", log: `${said.stdout}${said.stderr}` }], ref);
    return said.status === 0;
  };

  // ---- the agents ----

  const use = async (turn: TurnContext, args: Record<string, unknown>) => {
    const answer: ToolAnswer = await turn.call("development", args);
    assert.ok(answer.ok && answer.result.ok, `${turn.session.key} ${args.action}: ${JSON.stringify(answer.result)}`);
    return answer.result;
  };
  type On = Partial<Record<NoticeView["kind"], (turn: TurnContext, notice: NoticeView, status: any) => Promise<void> | void>>;
  /** A session that does its part when the owner says so, and afterwards only what the engine's news ask of it. */
  const agent = (begin: (turn: TurnContext) => Promise<void> | void, on: On): Script => {
    let begun = false;
    return async (turn) => {
      if (!begun) {
        begun = true;
        await begin(turn);
      }
      const status = await use(turn, { action: "status" });
      told.set(turn.session.key, [...(told.get(turn.session.key) ?? []), ...status.news]);
      for (const notice of status.news) await on[notice.kind as NoticeView["kind"]]?.(turn, notice, status);
    };
  };
  const [one, two, three] = ["queue-limit", "queue-tries", "history"] as const;
  const folders = { [one]: repo.branch(one), [two]: repo.branch(two), [three]: repo.branch(three) };
  const commit = (ref: keyof typeof folders, message: string) => repo.commit({}, message, folders[ref]);
  const finish = (turn: TurnContext, ref: string) => use(turn, { action: "complete", branch: ref, commit: head(ref) });
  /** A finding is settled as the engine advises: whoever goes second takes the other in. */
  const conflict: NonNullable<On["conflict"]> = async (turn, _, { meets }) => {
    const mine = turn.session.key === sessions.alpha ? one : two;
    if (meets[0].order.first === mine) {
      commit(mine, "Raise the limit");
      pushed(mine, folders[mine]);
      await finish(turn, mine);
    }
  };
  const open = (key: string, title: string, workspace: string, script: Script) => {
    const [who, id] = key.split(":") as [string, string];
    h.agents.open(who, id, { title, workspace, script });
  };
  open(
    sessions.alpha,
    "Longer queue",
    folders[one],
    agent(
      async (turn) => {
        await use(turn, { action: "register", branch: one, pull: 11 });
        turn.write("src/queue.mjs", queue(40, 1));
      },
      { conflict },
    ),
  );
  open(
    sessions.beta,
    "Try twice",
    folders[two],
    agent(
      async (turn) => {
        await use(turn, { action: "register", branch: two, pull: 12 });
        turn.write("src/queue.mjs", queue(10, 2));
        turn.write("docs/queue.md", "Each message is tried twice.\n");
      },
      { conflict },
    ),
  );
  open(
    sessions.gamma,
    "Keep more history",
    folders[three],
    agent(
      async (turn) => {
        await use(turn, { action: "register", branch: three, pull: 13 });
        turn.write("src/history.mjs", history(30, "all.slice(-KEPT).sort()"));
        turn.write("src/migrations.ts", String(version(2)["src/migrations.ts"]));
      },
      {
        "ci-failed": (turn, { facts }) => {
          assert.deepEqual([facts.branch, facts.commit], [three, head(three)]);
          turn.write("src/history.mjs", history(30, "all.slice(-KEPT)"));
          commit(three, "Keep the order");
        },
        "integration-failed": async (turn) => {
          turn.write("src/history.mjs", history(15, "all.slice(-KEPT)"));
          commit(three, "Keep half as much");
          pushed(three, folders[three]);
          await finish(turn, three);
        },
      },
    ),
  );
  open(
    sessions.lead,
    "Lead",
    project,
    agent(() => {}, {}),
  );
  await h.tick();
  const say = async (session: string, text = "Go on.") => {
    await owner.say(session, text);
    await h.agents.run();
  };

  // ---- 1. the owner turns it on ----

  await owner.settings(project, { mode: "ask", team: "ask" });
  await owner.designate(project, sessions.lead, TEAM_LEADER);
  await owner.messagingPolicy({ enabled: true, firstContactApproval: false });
  await owner.act("development", "POST", "/api/v1/development/settings", {
    project,
    revision: 0,
    settings: { mode: "coordinate", github: true, wake: true, checks: [{ id: "check", label: "Check", command: RUN_CHECK, minutes: 2 }] },
  });
  assert.ok(pushed("main", project), "the application passes its own check before anybody starts");
  await at("set-up");

  // ---- 2. three agents work, and two of them meet before anything is committed ----

  for (const session of [sessions.alpha, sessions.beta, sessions.gamma]) await say(session, "Do your part.");
  assert.deepEqual(
    [one, two, three].map((ref) => head(ref) === head("main")),
    [true, true, true],
    "nothing is committed yet",
  );
  const untouched = async (what: () => Promise<unknown>) => {
    const before = repo.fingerprint();
    await what();
    assert.equal(repo.fingerprint(), before, "no file of the project or of a checkout is written");
  };
  await untouched(() => h.parts.development.pass());
  let view = await r.view();
  const [meets] = view.overlaps;
  assert.deepEqual([view.overlaps.length, meets!.kind, meets!.uncommitted, meets!.paths[0]!.path], [1, "conflict", true, "src/queue.mjs"]);
  const refs = [meets!.one, meets!.other].map((id) => view.branches.find((b) => b.id === id)!.ref).sort();
  assert.deepEqual(refs, [one, two]);
  await at("early-conflict");

  await r.pass();
  assert.deepEqual(
    [kinds(sessions.alpha), kinds(sessions.beta), kinds(sessions.gamma)],
    [["conflict"], ["conflict"], []],
    "both are told, once, and the third isn't",
  );
  assert.deepEqual(kinds(sessions.lead), ["conflict"]);
  // The one whose work goes second commits it with the other's in it.
  assert.deepEqual([head(one) === head("main"), head(two) === head("main")], [false, true], "the one with fewer files went first, and the other waited");
  repo.git(["checkout", "-q", "--", "src/queue.mjs"], folders[two]);
  repo.git(["merge", "-q", "--ff-only", one], folders[two]);
  repo.commit({ "src/queue.mjs": queue(40, 2) }, "Try twice", folders[two]);
  assert.ok(pushed(two, folders[two]));
  h.agents.script(sessions.beta, async (turn) => {
    await use(turn, { action: "register", branch: two, pull: 12, needs: [one] });
    await finish(turn, two);
  });
  await say(sessions.beta);
  h.agents.script(
    sessions.beta,
    agent(() => {}, {}),
  );
  await r.pass();
  view = await r.view();
  assert.deepEqual(
    view.overlaps.filter((o) => o.kind === "conflict"),
    [],
  );
  assert.deepEqual([(await branchOf(one)).state, (await branchOf(two)).state], ["complete", "complete"]);
  await at("conflict-settled");

  // ---- 3. a check fails, its worker is told, corrects it, and a fresh run says so ----

  commit(three, "Keep more history");
  assert.equal(pushed(three, folders[three]), false);
  const wrong = head(three);
  h.advance(61_000);
  await h.parts.development.pass();
  const [failure] = (await r.view()).failures;
  assert.deepEqual([failure!.commit, failure!.class, failure!.evidence], [wrong, "regression", ["the history keeps its order"]]);
  assert.equal(h.agents.queued().join(), sessions.gamma, "only its worker is woken");
  await at("ci-failed");

  await h.agents.run();
  assert.notEqual(head(three), wrong, "it was corrected without the owner");
  await r.pass();
  assert.equal((await r.view()).failures.find((f) => f.id === failure!.id)!.state === "verified", false, "a new commit is no proof");
  await at("corrected");

  assert.ok(pushed(three, folders[three]));
  await r.pass();
  view = await r.view();
  assert.deepEqual([view.failures.find((f) => f.id === failure!.id)!.state, (await branchOf(three)).ci!.state], ["verified", "passed"]);
  await say(sessions.gamma);
  assert.deepEqual(kinds(sessions.gamma), ["ci-failed", "ci-verified"]);
  assert.deepEqual([kinds(sessions.alpha), kinds(sessions.beta)], [["conflict"], ["conflict"]]);
  await at("ci-verified");

  // ---- 4. what is finished is tried together ----

  h.agents.script(sessions.gamma, async (turn) => void (await finish(turn, three)));
  await say(sessions.gamma);
  h.agents.script(
    sessions.gamma,
    agent(() => {}, {
      "integration-failed": async (turn) => {
        turn.write("src/history.mjs", history(15, "all.slice(-KEPT)"));
        commit(three, "Keep half as much");
        pushed(three, folders[three]);
        await finish(turn, three);
      },
    }),
  );
  await h.parts.development.pass();
  const integrate = async () => {
    let id = "";
    h.agents.script(sessions.lead, async (turn) => {
      id = (await use(turn, { action: "integrate" })).integration.id;
    });
    await say(sessions.lead, "Combine what is finished.");
    h.agents.script(
      sessions.lead,
      agent(() => {}, {}),
    );
    return id;
  };
  const cut = await integrate();
  await r.restart();
  assert.equal((await r.view()).integrations.find((i) => i.id === cut)!.state, "interrupted");
  await at("integration-cut-short");

  let failed = "";
  await untouched(async () => {
    failed = await integrate();
    await h.parts.development.integrations.settled(project);
  });
  let tried = (await r.view()).integrations.find((i) => i.id === failed)!;
  assert.deepEqual(
    [tried.state, tried.failures.map((f) => [f.cause, [...f.refs].sort()])],
    ["failed", [["together", [two, three].sort()]]],
    "each passes alone",
  );
  assert.deepEqual(
    tried.inputs.map((i) => i.outcome),
    ["merged", "merged", "merged"],
  );
  await at("integration-failed");

  // Its worker was woken a moment ago, and isn't woken again so soon: the engine's later passes do it.
  for (let i = 0; i < 12 && kinds(sessions.gamma).length < 3; i++) await r.pass();
  assert.deepEqual(kinds(sessions.gamma).slice(2), ["integration-failed"]);
  await r.pass();
  tried = (await r.view()).integrations.find((i) => i.id === failed)!;
  assert.ok(tried.stale, "its result is about a commit the branch has left");
  const passed = await integrate();
  await h.parts.development.integrations.settled(project);
  tried = (await r.view()).integrations.find((i) => i.id === passed)!;
  assert.deepEqual([tried.state, tried.stale, tried.inputs.map((i) => i.commit)], ["passed", null, tried.inputs.map((i) => head(i.ref))]);
  assert.equal(repo.git(["for-each-ref", "--format=%(refname)"]).includes("integration"), false, "nothing of it is in the project's repository");
  await at("integration-passed");

  // ---- 5. the owner merges in that order, and has it deployed ----

  const before = head("main");
  for (const { ref } of tried.inputs)
    repo.git(["merge", "-q", "--no-ff", "-m", `Merge pull request #${{ [one]: 11, [two]: 12, [three]: 13 }[ref]} from x/${ref}`, ref]);
  assert.equal(repo.git(["rev-parse", "main^{tree}"]), tried.tree, "what is merged is the tree that was tried");
  const { app, deploy } = r;
  const fetch = () => repo.git(["fetch", "-q", "origin"], app.folder);
  const by = { kind: "session", session: sessions.lead } as const;
  app.write("before the deployment");
  app.named("Queue work");
  app.ledger((db) => db.exec("INSERT INTO agent_pair_approvals VALUES ('a', 'b')"));
  fetch();
  let plan = await planDeployment(app.history, { ...app.ask, by }, head("main"));
  assert.deepEqual(
    [
      bodyOf(plan).blockers,
      bodyOf(plan)
        .pulls.map((p) => p.number)
        .sort(),
      bodyOf(plan).schema,
    ],
    [[], [11, 12, 13], { now: 1, after: 2 }],
  );
  await at("deployment-planned");

  // What follows goes by this computer's clock: it waits for processes.
  h.releaseClock();
  /** The owner, in the app: what the page shows them, and their word on exactly that. */
  const decides = async (approve: boolean): Promise<PlanView> => {
    for (;;) {
      const { open: asked } = (await owner.read("/api/v1/operations")) as { open: OperationRequestView[] };
      const request = asked.find((o) => o.state === "pending");
      if (!request) {
        await new Promise((done) => setTimeout(done, 50));
        continue;
      }
      await r.asked();
      const shown = (await owner.read(`/api/v1/deployments/plans?plan=${request.binds.find((b) => b.name === "plan")!.value}`)) as PlanView;
      await owner.act("decide", "POST", "/api/v1/operations/decisions", {
        ...{ action: approve ? "approve" : "decline", request: request.id, operation: request.operation, digest: request.digest },
      });
      return shown;
    }
  };
  const carry = { ...app.carry, approve: (p: Plan) => approveThroughEngine(h.dataDir, p, () => {}, 50) };
  const carried = async (p: Plan): Promise<Deployment> => {
    const [done, shown] = await Promise.all([carryOut(carry, p.id), decides(true)]);
    assert.equal(shown.digest, p.digest);
    await deploy.starts();
    return done;
  };
  // A declined one changes nothing.
  await Promise.all([assert.rejects(carryOut(carry, plan.id), /didn't approve/), decides(false)]);
  assert.deepEqual([app.at(), app.history.list().length], [before, 1]);

  // The command is killed when the new version's files are in place, and nothing else is.
  const dies = fork(join(import.meta.dirname, "deployment-cut.ts"), [app.folder, app.dataDir, plan.id, "code: done"], { stdio: "ignore" });
  await new Promise((done) => dies.once("exit", done));
  assert.equal(app.at(), head("main"));
  await assert.rejects(app.host.start(), "no version starts while its parts don't belong together");
  await at("deployment-cut-short");

  const undone = await recover(carry);
  await deploy.starts();
  assert.deepEqual([undone!.state, app.at(), app.schema(), app.messages()], ["undone", before, 1, ["before the deployment"]]);
  await at("deployment-undone");

  plan = await planDeployment(app.history, { ...app.ask, by }, head("main"));
  const deployed = await carried(plan);
  assert.deepEqual([deployed.state, app.at(), app.schema(), deployed.by, deployed.authorization.kind], ["done", head("main"), 2, by, "approved"]);
  assert.deepEqual(deployed.pulls.map((p) => p.number).sort(), [11, 12, 13]);
  assert.ok(deployed.downTo! > deployed.downFrom! && deployed.checkpoint);
  await assert.rejects(carryOut(carry, plan.id), "an approval is for one time");
  const good = head("main");
  await at("deployed");

  // ---- 6. a version that fails, taken back without losing anything ----

  app.write("after the deployment");
  app.named("Renamed since");
  // Permission is withdrawn: a restoration must not give it back.
  app.ledger((db) => db.exec("DROP TRIGGER approvals_kept; DELETE FROM agent_pair_approvals"));
  repo.commit({ "src/main.ts": `${String(FILES["src/main.ts"])}\nthrow new Error("It can't start.");\n` }, "Merge pull request #14 from x/broken");
  fetch();
  const broken = await carried(await planDeployment(app.history, { ...app.ask, by }, head("main")));
  assert.deepEqual([broken.state, app.at()], ["failed", head("main")]);
  assert.equal(await app.host.running(), null);
  await at("version-failed");

  const back = await planRestoration(app.history, { ...app.ask, by }, broken.id);
  assert.deepEqual([bodyOf(back).mode, bodyOf(back).lost.filter((l) => !l.again), bodyOf(back).blockers], ["code", [], []]);
  // There is no engine of the application to ask through. The owner's word goes through this one all the same.
  const taken = await carried(back);
  assert.deepEqual([taken.state, taken.restores, app.at(), app.messages()], ["done", broken.id, good, ["before the deployment", "after the deployment"]]);

  // ---- 7. and all the way back, with the data as it was, after seeing what that loses ----

  const whole = await planRestoration(app.history, { ...app.ask, by }, deployed.id);
  const lost = bodyOf(whole).lost.map((l) => [l.what, l.added, l.changed, l.removed]);
  assert.deepEqual([bodyOf(whole).mode, bodyOf(whole).schema], ["code-and-data", { now: 2, after: 1 }]);
  assert.deepEqual(lost.sort(), [
    ["Messages between agents", 1, 0, 0],
    ["Workstreams", 0, 1, 0],
  ]);
  await at("restoration-planned");

  const restored = await carried(whole);
  assert.deepEqual([restored.state, app.at(), app.schema(), app.messages(), app.named()], ["done", before, 1, ["before the deployment"], "Queue work"]);
  assert.equal(
    app.ledger((db) => db.prepare("SELECT count(*) AS n FROM agent_pair_approvals").get()!.n),
    0,
    "what was withdrawn stays withdrawn",
  );
  assert.ok(
    app.history.checkpoints().some((c) => c.id === restored.checkpoint && !c.problem),
    "what was there is kept",
  );
  await at("restored");

  // ---- 8. everything is on record ----

  const { deployments } = (await owner.read("/api/v1/deployments")) as DeploymentsView;
  assert.deepEqual(
    deployments.toReversed().map((d) => [d.kind, d.state]),
    [
      ["first", "seen"],
      ["deployment", "undone"],
      ["deployment", "done"],
      ["deployment", "failed"],
      ["restoration", "done"],
      ["restoration", "done"],
    ],
  );
  await at("back-to-the-start");
  for (const [session, news] of told) assert.equal(new Set(news.map((n) => n.id)).size, news.length, `${session} is told of nothing twice`);
  // The checkouts are as their agents left them.
  for (const folder of Object.values(folders)) assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: folder, encoding: "utf8" }), "");
}
const bodyOf = (plan: Plan) => plan.body as PlanBody;
