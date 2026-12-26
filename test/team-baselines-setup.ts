// What test/team-baselines.test.ts and its 6 further parts (test/team-baselines-2.test.ts to -7.test.ts) share. They were one
// file, split by running time so that CI runs the parts side by side; no test was changed.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";
import type { Agent, Sink } from "../src/agents/types.ts";
import { PLAN_SCHEMA, type TeamTaskView } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { composeEngine, type EngineParts, watchTurns } from "../src/compose.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { TeamBaselines } from "../src/team-baselines.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { atCommits } from "./team-commits.ts";

export const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
export const REVIEWS = roleTemplates().find((r) => r.actions.includes("review"))!.id;
export const [LEAD, WORKER, OTHER, REVIEWER] = ["test:lead", "test:worker", "test:other", "test:reviewer"];
export const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

export const folder = (t: TestContext, name: string) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
};

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    windowsHide: true,
  });

/**
 * The composed engine over one project with one planned task for the worker, and with `second` another for the other
 * session: beside the first, or after it. `stop` and `start` are an engine restart. `moment` is called wherever the
 * engine waits for the logs or for how a session is listed. `at` is the project's folder, `repository` a folder with a
 * git repository made in it, and `where` the folders sessions work in from the start, by their path in the project's.
 * `tree`: the repository has a linked worktree beside the project's folder. `client`: where the sessions' logs stand, and
 * how they are found, when it isn't one folder of them all.
 */
export async function setup(
  root: string,
  {
    team = true,
    second = false,
    files = {},
    moment = () => {},
    at = "project",
    repository,
    where = {},
    tree = false,
    client,
    also = [],
    limits,
  }: {
    /** The project's claim limits from the start, where they aren't the defaults. */
    limits?: Record<string, number>;
    team?: boolean;
    second?: boolean | "after";
    /** More tasks after those, each for a session and after the tasks with these keys. */
    also?: ReadonlyArray<{ key: string; agent: string; after: readonly string[] }>;
    files?: Record<string, string>;
    moment?: () => void;
    at?: string;
    repository?: string;
    where?: Record<string, string>;
    tree?: boolean;
    client?: Pick<Agent, "discover"> & { log: (id: string) => string };
  } = {},
) {
  const [dataDir, project, logs] = ["data", at, "logs"].map((name) => join(root, name));
  for (const dir of [dataDir, project, logs]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, ".gitignore"), "ignored/\n");
  writeFileSync(join(project, ".env.local"), "A=1\n");
  for (let i = 0; i < 24; i++) writeFileSync(join(project, `old-${i}.txt`), `old ${i}\n`);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(project, path, ".."), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  if (repository !== undefined) git(join(root, repository), "init", "-q");
  if (tree) for (const args of ["add -A", "commit -qm one", "worktree add -q ../tree"]) git(project, ...args.split(" "));
  const agent: Agent = {
    id: "test",
    name: "Test",
    discover: client?.discover ?? (() => (existsSync(logs) ? readdirSync(logs).map((f) => join(logs, f)) : [])),
    parseLine(value: any, line, sink: Sink) {
      sink.session({ sessionId: value.session, file: line.path, cwd: value.cwd ?? project, at: value.at, parent: "none" });
      if (value.used)
        sink.event(
          {
            key: `${line.path}:${line.offset}`,
            sessionId: value.session,
            model: "m",
            at: value.at,
            input: 1,
            output: 1,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          "max",
        );
      if (value.phase)
        sink.turn?.({ sessionId: value.session, phase: value.phase, at: value.at, ...(value.phase === "end" && { ended: "finished" as const }) });
    },
    items: (value: any, at) => (value.tool ? [{ id: `${at}`, role: "assistant", at: value.at, tool: { name: "Edit", input: value.tool } } as never] : []),
  };
  let calls = 0;
  const handed: string[] = [];
  const s = {
    handed,
    /** Where a session works, when it isn't the project's own folder. */
    where: new Map(Object.entries(where).map(([session, path]) => [session, join(project, path)])),
    /** Where its client has a session by now, when its log doesn't say so yet. `moves`: the client can tell that at any time. */
    now: new Map<string, string>(),
    moves: false,
    /** The folder its client has a session in. */
    client: (session: string) => s.now.get(session) ?? s.where.get(session) ?? project,
    dataDir,
    project,
    parts: undefined as unknown as EngineParts,
    turns: undefined as unknown as ReturnType<typeof watchTurns>,
    start() {
      s.parts = composeEngine({
        ledger: join(dataDir, "ledger.db"),
        dataDir,
        agents: [agent],
        integrations: (db) => {
          const all = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, [agent]) });
          all.register({
            id: "test",
            name: "Test",
            tools: ["list_tasks", "claim_task", "report_progress", "release_task", "review_task", "propose_plan"],
            identity: { resolve: async () => ({ ok: false, reason: "Not asked here." }), stillMatches: () => false, grantContextKey: () => "none" },
            billing: { verify: () => ({ source: "subscription", paidFallback: false }) },
            delivery: {
              availability: () => ({ ok: true, needsWake: false }),
              observe: () => "unknown",
              dispatch: async (id: string) => (handed.push(id), { state: "queued" }),
            },
            replies: { status: () => undefined, send: (id: string) => (handed.push(id), { id: "sent" }) },
            sessions: {
              eligibility: (id: string) => {
                moment();
                return { ok: true as const, session: { agent: "test", sessionId: id, title: id, workspace: s.client(`test:${id}`) } };
              },
              folderNow: (id: string) => (s.moves ? s.client(`test:${id}`) : undefined),
              list: () => [],
            },
          } as never);
          return all;
        },
      });
      s.turns = watchTurns(s.parts);
      const { refresh } = s.parts.turnLogs.now!;
      s.parts.turnLogs.now!.refresh = async (sessions) => {
        moment();
        await refresh(sessions);
        await wait(1);
        moment();
      };
      s.parts.engine.discover();
      s.parts.engine.poll();
    },
    async stop() {
      await s.settled();
      s.parts.db.close();
    },
    /** Everything the engine began by itself is over. */
    async settled() {
      for (let i = 0; i < 2; i++) {
        await s.parts.workClaims.teamSettled();
        await s.turns.turnChanges.settled();
        await s.parts.teamBaselines.settled();
      }
      await s.parts.workClaims.teamSettled();
    },
    async poll() {
      s.parts.engine.discover();
      s.parts.engine.poll();
      await s.settled();
    },
    async call(session: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
      const principal: AgentSessionPrincipal = {
        kind: "agent-session",
        agent: "test",
        sessionId: session.slice("test:".length),
        workspace: s.client(session),
        evidence: [{ kind: "runtime-corroborated", source: "test" }],
        trust: "corroborated",
      };
      return s.parts.tools.get(name)!.run({ principal, integration: "test", args, idempotencyKey: `c${++calls}`, meta: undefined, grantExpiresAt: 0 } as never);
    },
    /** The log a session goes on in, when it isn't the one it began. */
    logs: new Map<string, string>(),
    logOf: (session: string) => s.logs.get(session) ?? client?.log(session.slice("test:".length)) ?? join(logs, `${session.slice("test:".length)}.jsonl`),
    /** Its client writes its log anew, in a file that wasn't there, and goes on in that one. */
    goesOn(session: string) {
      const file = join(logs, `log-${s.logs.size}-${++calls}.jsonl`);
      copyFileSync(s.logOf(session), file);
      s.logs.set(session, file);
    },
    /** A line in a session's own log. The engine reads it only when something has it read. */
    log(session: string, phase?: "start" | "end", more: { at?: number; used?: true; cwd?: string; tool?: string } = {}) {
      const id = session.slice("test:".length);
      const cwd = s.where.get(session);
      const file = s.logOf(session);
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify({ session: id, at: Date.now(), phase, cwd, ...more })}\n`);
    },
    write(path: string, text: string) {
      mkdirSync(join(project, path, ".."), { recursive: true });
      appendFileSync(join(project, path), text);
    },
    delete: (path: string) => rmSync(join(project, path)),
    /** As a delivery does right before its message is handed over. */
    async baseline(session = WORKER) {
      const taken = (await s.parts.teamBaselines.beforeHandoff(session)) as boolean[] | undefined;
      await wait(3);
      return !!taken?.every(Boolean);
    },
    run: "",
    leader: "",
    view: (n = 0): TeamTaskView => s.parts.workClaims.runTasks(s.run)[n],
    async claim() {
      const answer = await s.call(s.view().offer!.to, "claim_task", { task: s.view().task, offer: s.view().offer!.id });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      return answer.claim as string;
    },
    /** The worker says it is done, and the reviewer approves. */
    async finish(claim: string, of?: () => TeamTaskView): Promise<string> {
      const view = of ?? s.view;
      const { revision, task } = view();
      const proposed = await s.call(view().claim!.session, "report_progress", {
        claim,
        proposal: {
          revision,
          evidence: [{ label: "check", ref: "ran it" }],
          report: { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] },
        },
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const designation = (s.parts.db.prepare("SELECT id FROM work_designations WHERE session = ? AND state = 'live'").get(REVIEWER) as { id: string }).id;
      const taken = await s.call(REVIEWER, "review_task", { designation, proposal: proposed.proposal });
      const verdict = await s.call(REVIEWER, "review_task", { review: taken.review, verdict: "approved", findings: [], summary: "Fine." });
      assert.equal(verdict.ok, true, JSON.stringify(verdict));
      await s.poll();
      // What the engine does by itself every few seconds, and every minute.
      await s.turns.reconcile();
      s.parts.workClaims.sweep();
      await s.settled();
      return s.parts.workingState.task(task)!.status;
    },
    checks: () =>
      s.parts.db
        .prepare("SELECT state, files FROM team_turn_checks ORDER BY turn")
        .all()
        .map((r) => ({ ...r })) as Array<{ state: string; files: string | null }>,
  };
  for (const session of [LEAD, WORKER, OTHER, REVIEWER]) s.log(session);
  s.start();
  s.parts.projects.register(project);
  const id = s.parts.projects.contactPlacement(project)!.project!.id;
  if (!team) return s;
  s.parts.workClaims.setSettings(id, { mode: "ask", team: "ask", ...(limits && { limits }) });
  s.leader = (await s.parts.workClaims.designate(id, LEAD, TEAM_LEADER)).designation;
  await s.parts.workClaims.designate(id, REVIEWER, REVIEWS);
  s.run = s.parts.teamRuns.start(id, { goal: "Ship it.", leader: s.leader }).id;
  const planned = await s.call(LEAD, "propose_plan", {
    run: s.run,
    designation: s.leader,
    plan: {
      schema: PLAN_SCHEMA,
      workstream: { create: { name: "Shipping", purpose: "" } },
      tasks: [
        { key: "one", title: "One", objective: "Do one.", acceptance: ["done"], dependencies: [], agent: WORKER, reviewer: REVIEWER },
        ...(second
          ? [
              {
                key: "two",
                title: "Two",
                objective: "Do two.",
                acceptance: ["done"],
                dependencies: second === "after" ? ["one"] : [],
                agent: OTHER,
                reviewer: REVIEWER,
              },
            ]
          : []),
        ...also.map(({ key, agent, after }) => ({
          key,
          title: key,
          objective: `Do ${key}.`,
          acceptance: ["done"],
          dependencies: after,
          agent,
          reviewer: REVIEWER,
        })),
      ],
    },
  });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  const plan = s.parts.teamPlans.waitingFor(s.run)!;
  await s.parts.workClaims.readWaiting(s.parts.teamPlans.named(plan.id));
  s.parts.teamPlans.approve(plan.id, plan.revision);
  await s.settled();
  return s;
}

/**
 * The snapshot store without git, for a test that goes through many moments: the same answers about small folders.
 * `moment` is called before and after everything a look waits for. The states are kept right before the folder is
 * looked through for the files its snapshot leaves out, so that wait has one too.
 */
export function quickStore(t: TestContext, moment: () => void) {
  const trees = new Map<string, Record<string, string>>();
  const store = WorkspaceSnapshots.prototype;
  const waits =
    <A extends unknown[], R>(answer: (...args: A) => R) =>
    async (...args: A): Promise<R> => {
      moment();
      await wait(1);
      const said = answer(...args);
      await wait(1);
      moment();
      return said;
    };
  const snapshot = (cwd: string) => {
    const names = readdirSync(cwd, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    const paths = names.map((f) => join(f.parentPath, f.name)).filter((path) => !/[\\/](ignored|\.git)[\\/]|\.env/.test(path));
    const files = Object.fromEntries(paths.sort().map((path) => [relative(cwd, path).replaceAll("\\", "/"), readFileSync(path, "utf8")]));
    const tree = createHash("sha1").update(JSON.stringify(files)).digest("hex");
    trees.set(tree, files);
    return tree;
  };
  const changed = (_cwd: string, from: string, to: string) => {
    const [a, b] = [trees.get(from)!, trees.get(to)!];
    const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((path) => a[path] !== b[path]);
    return differ.map((path) => ({ path, status: !(path in a) ? "A" : !(path in b) ? "D" : "M" }));
  };
  t.mock.method(store, "snapshot", waits(snapshot));
  t.mock.method(store, "changed", waits(changed) as never);
  t.mock.method(
    store,
    "paths",
    waits((_cwd: string, tree: string) => Object.keys(trees.get(tree)!)),
  );
  t.mock.method(
    store,
    "diff",
    async (cwd: string, from: string, to: string) => changed(cwd, from, to).map((f) => ({ ...f, added: 1, removed: 0, binary: false })) as never,
  );
  t.mock.method(store, "keep", () => moment());
}

/** Why the task waits for the owner, and the files named. */
export const found = (s: Awaited<ReturnType<typeof setup>>) =>
  s.view().found.map((f) => [f.reason, f.why, ...f.files.map((x) => `${x.status} ${x.path} ${x.concern}`)]);

/** The next so many looks at a folder fail. A turn's own measurement isn't one. */
export function failingLooks(t: TestContext) {
  const looks = { fails: 0, failed: 0 };
  const made = TeamBaselines.prototype as unknown as { take(folder: string, key: string): Promise<unknown> };
  const { take } = made;
  t.mock.method(made, "take", async function (this: typeof made, folder: string, key: string) {
    if (looks.fails <= 0) return take.call(this, folder, key);
    looks.fails--;
    looks.failed++;
    throw new Error("the folder's state couldn't be taken");
  });
  return looks;
}

/** A session takes the task it is offered, writes one file in a turn, and it is approved: how the task stands then, and what was found about it. */
export async function does(s: Awaited<ReturnType<typeof setup>>, n: number, file: string, first: () => void = () => {}) {
  const claim = await turnOn(s, n, file);
  first();
  return [await s.finish(claim, () => s.view(n)), s.view(n).found];
}

/** A session takes the task it is offered and writes one file in a turn: its claim. */
export async function turnOn(s: Awaited<ReturnType<typeof setup>>, n: number, file: string): Promise<string> {
  const { to, id } = s.view(n).offer!;
  const { claim } = await s.call(to, "claim_task", { task: s.view(n).task, offer: id });
  await s.baseline(to);
  s.log(to, "start");
  await s.poll();
  s.write(file, "done\n");
  s.log(to, "end");
  await s.poll();
  return claim;
}

/**
 * How the run's tasks stood in the ledger right after each commit that changed it, from now on and with how they stand
 * now first: each task's status and how many offers of it there are, in the plan's order, as `done:1 open:1`. What an
 * engine that stopped right after a commit would leave is one of these, so two things are in one transaction only if
 * no state here has one without the other.
 */
export function afterCommits(s: Awaited<ReturnType<typeof setup>>, ends = false): string[] {
  // With `ends`, how each offer and each claim of the task stands, oldest first, as `open/declined,pending/active`.
  const read = s.parts.db.prepare(
    `SELECT json_extract(t.body, '$.status') AS status, (SELECT count(*) FROM work_offers o WHERE o.task = rt.task) AS offers,
            (SELECT group_concat(state) FROM (SELECT state FROM work_offers o WHERE o.task = rt.task ORDER BY o.created_at, o.state = 'pending')) AS offered,
            (SELECT group_concat(state) FROM (SELECT state FROM work_claims c WHERE c.task = rt.task ORDER BY c.id)) AS held
       FROM team_run_tasks rt JOIN work_tasks t ON t.id = rt.task ORDER BY rt.position`,
  );
  type Row = { status: string; offers: number; offered: string | null; held: string | null };
  const now = () => (read.all() as Row[]).map((t) => (ends ? `${t.status}/${t.offered ?? ""}/${t.held ?? ""}` : `${t.status}:${t.offers}`)).join(" ");
  const states = [now()];
  atCommits(s.parts.db, () => {
    if (now() !== states.at(-1)) states.push(now());
  });
  return states;
}

// ---- another session at work beside a turn ----

/** What is found of a task's turns, each with the session it names and its files. */
export const beside = (s: Awaited<ReturnType<typeof setup>>) => s.view().found.map((f) => [f.reason, f.why, f.session, f.files.map((x) => x.path)]);

/**
 * A turn of the worker, and one of the other session that began before it, did `other` and went on into it. `late`: the
 * other session's log isn't read before `read` is called.
 */
export async function together(
  s: Awaited<ReturnType<typeof setup>>,
  how: { moves?: string; quiet?: true; restart?: true; goesOn?: true; late?: true },
  work: () => void,
  tool?: string,
) {
  const claim = await s.claim();
  const held: Array<() => void> = [];
  const others = (phase?: "start" | "end", more: { used?: true; cwd?: string } = {}) => {
    const at = Date.now();
    if (how.late) held.push(() => s.log(OTHER, phase, { at, ...more }));
    else s.log(OTHER, phase, { at, ...more });
  };
  others("start");
  others(undefined, { used: true });
  await wait(5);
  await s.poll();
  if (how.restart) {
    await s.stop();
    s.start();
    await s.settled();
  }
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  work();
  if (tool) s.log(WORKER, undefined, { tool });
  if (!how.quiet) others(undefined, { used: true });
  if (!how.goesOn) others("end");
  await s.poll();
  if (how.moves) others(undefined, { cwd: how.moves });
  await wait(5);
  await s.poll();
  s.log(WORKER, "end");
  await s.poll();
  const read = async () => {
    for (const say of held.splice(0)) say();
    await s.poll();
  };
  return { claim, read };
}
