// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { claude } from "../src/agents/claude.ts";
import { codex } from "../src/agents/codex.ts";
import { deepseek } from "../src/agents/deepseek.ts";
import { grok } from "../src/agents/grok.ts";
import type { Agent, Sink } from "../src/agents/types.ts";
import { PLAN_SCHEMA, type TeamTaskView } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { composeEngine, type EngineParts, watchTurns } from "../src/compose.ts";
import { config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { TeamBaselines, trackedFiles, watchedFiles } from "../src/team-baselines.ts";
import { sensitiveConcern } from "../src/team-sensitive.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { atCommits } from "./team-commits.ts";

const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
const REVIEWS = roleTemplates().find((r) => r.actions.includes("review"))!.id;
const [LEAD, WORKER, OTHER, REVIEWER] = ["test:lead", "test:worker", "test:other", "test:reviewer"];
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const folder = (t: TestContext, name: string) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
};

const git = (cwd: string, ...args: string[]) =>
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
async function setup(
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
function quickStore(t: TestContext, moment: () => void) {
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
const found = (s: Awaited<ReturnType<typeof setup>>) =>
  s.view().found.map((f) => [f.reason, f.why, ...f.files.map((x) => `${x.status} ${x.path} ${x.concern}`)]);

test("a file deleted before the engine noticed the turn needs the owner, though the turn's own measurement never saw it", async (t) => {
  const s = await setup(folder(t, "ac-team-gap-"));
  assert.equal(await s.baseline(), true);
  s.log(WORKER, "start");
  s.delete("old-1.txt");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "done\n");
  s.log(WORKER, "end");
  await s.poll();
  const measured = s.parts.db.prepare("SELECT status, files FROM turn_changes").get() as { status: string; files: string };
  assert.deepEqual([measured.status, JSON.parse(measured.files).map((f: { path: string }) => f.path)], ["complete", ["work.txt"]], "as it is measured");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [["sensitive-change", "files", "D old-1.txt deleted"]]);
  // It was gone at the first look in the turn, and there right before it: said to be around the turn, not made in it.
  assert.deepEqual(
    s.view().found.map((f) => [f.session, f.around]),
    [[WORKER, true]],
  );
  await s.stop();
});

test("a file the snapshots leave out needs the owner when it changed, was added or removed; nothing of what it says is stored", async (t) => {
  const files = { "ignored/credentials.json": "one", "keys/old.pem": "SECRET-ONE", "node_modules/thing/.env": "x" };
  const s = await setup(folder(t, "ac-team-left-out-"), { files });
  assert.equal(await s.baseline(), true);
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write(".env.local", "TOKEN=SECRET-TWO\n");
  s.write("ignored/credentials.json", " two");
  s.write("ignored/notes.txt", "not watched");
  s.write("keys/id_ed25519", "SECRET-THREE");
  s.delete("keys/old.pem");
  s.write("node_modules/thing/.env", "not watched either");
  s.write("work.txt", "done\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(
    found(s).map(([reason, why, ...files]) => [reason, why, files.sort()]),
    [
      [
        "sensitive-change",
        "files",
        ["A keys/id_ed25519 authorization", "D keys/old.pem deleted", "M .env.local authorization", "M ignored/credentials.json authorization"],
      ],
    ],
  );
  const stored = JSON.stringify(s.checks());
  for (const secret of ["SECRET", "TOKEN"]) assert.ok(!stored.includes(secret));
  assert.deepEqual(Object.keys(JSON.parse(s.checks()[0].files!)[0]).sort(), ["concern", "path", "status"], "no size, no time, no hash");
  await s.stop();
});

test("a file git tracks is the owner's once it is gone, also one the snapshots leave out, however it went; a changed or a new one of those asks nothing", async (t) => {
  type Engine = Awaited<ReturnType<typeof setup>>;
  const file = "data/catalog.sqlite";
  /** One of them by its path in a checkout, and that checkout. */
  type Act = (s: Engine, path: string, at: string) => unknown;
  const looked = (s: Engine, at: string) => s.parts.teamBaselines.baselineFor(OTHER, at);
  const gone: Record<string, Act> = {
    deleted: (_s, path) => rmSync(path),
    "deleted and committed": (_s, _path, at) => (git(at, "rm", "-q", file), git(at, "commit", "-qm", "two")),
    "renamed away": (s, path) => renameSync(path, join(s.project, "..", "elsewhere.sqlite")),
    "put back after a look": async (s, path, at) => {
      const said = readFileSync(path);
      rmSync(path);
      assert.equal(await looked(s, at), true);
      writeFileSync(path, said);
    },
    "renamed in place": (_s, _path, at) => git(at, "mv", file, "data/other.sqlite"),
    "its folder a link to where it went": (s, path) => {
      const away = join(s.project, "..", "away");
      renameSync(join(path, ".."), away);
      symlinkSync(away, join(path, ".."), "junction");
    },
    "taken out of git": (_s, _path, at) => git(at, "rm", "-q", "--cached", file),
  };
  const asks: Array<[string, Act, string[]]> = Object.entries(gone).map(([how, act]) => [how, act, [`D ${file} deleted`]]);
  const others: typeof asks = [
    ["changed", (_s, path) => appendFileSync(path, "more"), []],
    ["a new one", (_s, _path, at) => (writeFileSync(join(at, "data/new.sqlite"), "new"), git(at, "add", "-A")), []],
    ["one git doesn't track", (_s, _path, at) => rmSync(join(at, ".git-knows-nothing.log")), []],
    ["in build output", (_s, _path, at) => rmSync(join(at, "dist/app.js")), ["D dist/app.js deleted"]],
    [
      "with its repository, for a time",
      async (s, _path, at) => {
        renameSync(join(at, ".git"), join(at, "../kept.git"));
        assert.equal(await looked(s, at), true, "a plain folder, as far as anybody can tell");
        renameSync(join(at, "../kept.git"), join(at, ".git"));
      },
      [`D ${file} deleted`, "D dist/app.js deleted"],
    ],
    [
      "in a submodule",
      async (s, _path, at) => {
        const library = join(s.project, "..", "library");
        mkdirSync(library);
        writeFileSync(join(library, "page.ts"), "one\n");
        for (const args of ["init -q", "add -A", "commit -qm one"]) git(library, ...args.split(" "));
        git(at, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.replaceAll("\\", "/"), "web/library");
        assert.equal(await looked(s, at), true);
        rmSync(join(at, "web/library/page.ts"));
      },
      ["D web/library/page.ts deleted"],
    ],
    ["ignored, and tracked all the same", (_s, _path, at) => rmSync(join(at, "ignored/kept.txt")), ["D ignored/kept.txt deleted"]],
  ];
  const files = { [file]: "one", "dist/app.js": "one\n", "web/page.ts": "one\n", "ignored/kept.txt": "one\n" };
  const places: Array<[string, Parameters<typeof setup>[1], string, typeof asks]> = [
    ["the project", {}, "", [...asks, ...others]],
    ["a folder in it", { where: { [WORKER]: "web" } }, "", asks.slice(0, 1)],
    ["a linked worktree", { where: { [WORKER]: "../tree" } }, "../tree", [...asks.slice(0, 4), others[4]]],
    ["a project in a folder of the repository", { at: "repo/web", repository: "repo" }, "", asks.slice(0, 4)],
  ];
  for (const [where, options, at, cases] of places)
    for (const [how, act, needs] of cases) {
      const s = await setup(folder(t, "ac-team-tracked-"), { files, repository: "project", tree: !options!.at, ...options });
      if (options!.at) for (const args of ["add -A", "commit -qm one"]) git(s.project, ...args.split(" "));
      const checkout = join(s.project, at);
      if (how.startsWith("ignored")) git(checkout, "add", "-f", "ignored/kept.txt");
      writeFileSync(join(checkout, ".git-knows-nothing.log"), "x");
      const claim = await s.claim();
      await s.baseline();
      s.log(WORKER, "start");
      await s.poll();
      await act(s, join(checkout, file), checkout);
      s.write(join(at, "work.txt"), "done\n");
      await wait(2);
      s.log(WORKER, "end");
      await s.poll();
      const said = `${where}, ${how}: ${JSON.stringify(found(s))}`;
      assert.equal(await s.finish(claim), needs.length ? "open" : "done", said);
      const named = needs.map((f) => (options!.at ? f.replace("D ", "D web/") : f));
      const asked = found(s).map(([reason, why, ...of]) => [reason, why, ...of.sort()]);
      assert.deepEqual(asked, needs.length ? [["sensitive-change", "files", ...named]] : [], said);
      await s.stop();
    }
});

test("a tracked file the snapshots leave out that goes outside every turn, or while the engine is down, is the owner's", async (t) => {
  const file = "data/catalog.sqlite";
  for (const down of [false, true]) {
    const s = await setup(folder(t, "ac-team-tracked-"), { files: { [file]: "one" }, repository: "project", tree: true });
    const claim = await s.claim();
    await s.baseline();
    if (down) await s.stop();
    git(s.project, "rm", "-q", file);
    git(s.project, "commit", "-qm", "two");
    if (down) s.start();
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    s.write("work.txt", "done\n");
    await wait(2);
    s.log(WORKER, "end");
    await s.poll();
    assert.equal(await s.finish(claim), "open");
    assert.deepEqual(
      s.view().found.map((f) => [f.reason, f.session, f.files.map((x) => `${x.status} ${x.path}`)]),
      [["sensitive-change", null, [`D ${file}`]]],
    );
    const { left_out } = s.parts.db.prepare("SELECT left_out FROM team_folder_looks").get() as { left_out: string };
    assert.deepEqual(Object.keys(JSON.parse(left_out)), [".env.local"], "it is watched for no longer");
    await s.stop();
  }
});

test("a file with a sensitive path that git tracks is watched in build output too; one it doesn't track there is not", async (t) => {
  const files = { "build/release.yml": "one\n", "vendor/bundle/auth.js": "one\n" };
  const s = await setup(folder(t, "ac-team-tracked-"), { files, repository: "project", tree: true });
  s.write("build/secrets.json", "made by a build");
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  s.write("build/release.yml", "two\n");
  s.write("build/secrets.json", " again");
  s.write("dist/token.js", "made by a build");
  s.write("out/billing.js", "kept\n");
  git(s.project, "add", "-f", "out/billing.js");
  s.delete("vendor/bundle/auth.js");
  await wait(2);
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  const [[reason, why, ...named], ...more] = found(s);
  assert.deepEqual(
    [reason, why, named.sort(), more],
    ["sensitive-change", "files", ["A out/billing.js billing", "D vendor/bundle/auth.js deleted", "M build/release.yml release"], []],
  );
  await s.stop();
});

test("where git can't say what it tracks no look is made: the task waits, and is completed once it can", async (t) => {
  const s = await setup(folder(t, "ac-team-tracked-"), { files: { "data/catalog.sqlite": "one" }, repository: "project", tree: true });
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "done\n");
  await wait(2);
  s.log(WORKER, "end");
  await s.poll();
  const index = join(s.project, ".git", "index");
  const kept = readFileSync(index);
  writeFileSync(index, "no index");
  assert.equal(await s.baseline(), false);
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [], "nothing is known, so nothing is said");
  writeFileSync(index, kept);
  assert.equal(await s.baseline(), true);
  s.parts.workClaims.sweep();
  await s.settled();
  assert.equal(s.parts.workingState.task(s.view().task)!.status, "done");
  await s.stop();
});

test("what git tracks in a folder is read by name: from its own index, in a folder of a repository, a linked worktree and a submodule, and never from a repository around it", async (t) => {
  const root = folder(t, "ac-team-names-");
  const [outer, inner, tree] = ["outer", "outer/inner", "tree"].map((name) => join(root, name));
  const put = (at: string, path: string) => {
    mkdirSync(join(at, path, ".."), { recursive: true });
    writeFileSync(join(at, path), "x");
  };
  const commit = (at: string) => (git(at, "add", "-A"), git(at, "commit", "-qm", "one"));
  const names = async (at: string, repository = at) => (await trackedFiles(at, repository)).sort();
  for (const path of ["a.db", "web/\u00e9 b.sqlite", "inner/c.db"]) put(outer, path);
  git(outer, "init", "-q");
  assert.deepEqual(await names(outer), [], "nothing is tracked yet");
  commit(outer);
  assert.deepEqual(await names(outer), ["a.db", "inner/c.db", "web/\u00e9 b.sqlite"]);
  assert.deepEqual(await names(join(outer, "web"), outer), ["\u00e9 b.sqlite"]);
  git(outer, "worktree", "add", "-q", tree);
  git(tree, "rm", "-q", "a.db");
  assert.deepEqual([await names(tree), (await names(outer)).length], [["inner/c.db", "web/\u00e9 b.sqlite"], 3], "each checkout has its own");
  const library = join(root, "library");
  put(library, "d.db");
  git(library, "init", "-q");
  commit(library);
  git(outer, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.replaceAll("\\", "/"), "web/sub");
  assert.deepEqual(await names(outer), [".gitmodules", "a.db", "inner/c.db", "web/sub/d.db", "web/\u00e9 b.sqlite"]);
  assert.deepEqual(await names(join(outer, "web"), outer), ["sub/d.db", "\u00e9 b.sqlite"]);
  // Its .git is gone: what the repository around it tracks there is something else.
  await assert.rejects(names(inner));
  await assert.rejects(trackedFiles(outer, outer, 1), "too slow");
});

test("a turn with no look at its folder from before it needs the owner; the look at its end serves the next one", async (t) => {
  // The folder couldn't be looked at, so the task isn't offered, until its session is in a turn already.
  const blind = t.mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => {
    throw new Error("not now");
  });
  const s = await setup(folder(t, "ac-team-no-look-"));
  assert.equal(s.view().offer, null);
  blind.mock.restore();
  s.log(WORKER, "start");
  await wait(3);
  s.parts.workClaims.sweep();
  await s.settled();
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.deepEqual(s.checks(), [{ state: "none", files: null }]);
  await wait(3);
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "two\n");
  s.log(WORKER, "end");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [["unassessed", "no-baseline"]], "the first turn alone");
  assert.deepEqual(s.checks(), [
    { state: "none", files: null },
    { state: "complete", files: "[]" },
  ]);
  await s.stop();
});

test("with a look before each turn, and nothing that needs the owner, the rule completes the task", async (t) => {
  const s = await setup(folder(t, "ac-team-looked-"));
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
  await s.stop();
});

test("an engine that stopped during a turn compared nothing: the check it left is given up, and the owner decides", async (t) => {
  const s = await setup(folder(t, "ac-team-restart-"));
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["under-way"],
  );
  await s.stop();
  s.delete("old-2.txt");
  s.start();
  s.log(WORKER, "end");
  await s.poll();
  await s.turns.reconcile();
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["failed"],
  );
  assert.equal(await s.finish(claim), "open");
  assert.ok(found(s).some(([reason, why]) => reason === "unassessed" && why === "not-measured"));
  await s.stop();
});

/** The worker's one ordinary turn, in which it takes the task. */
async function worked(s: Awaited<ReturnType<typeof setup>>) {
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  await wait(3);
  return claim;
}
/** Each thing found, with the session it names: null when nobody can tell whose it was. */
const named = (s: Awaited<ReturnType<typeof setup>>) => s.view().found.map((f) => [f.reason, f.why, f.session, ...f.files.map((x) => `${x.status} ${x.path}`)]);

test("a turn whose marks say no time leaves no record, and what it changed is found all the same", async (t) => {
  const s = await setup(folder(t, "ac-team-untimed-"));
  const claim = await worked(s);
  s.log(WORKER, "start", { at: undefined });
  await s.poll();
  s.write("src/billing.ts", "export const free = true;\n");
  s.log(WORKER, "end", { at: undefined });
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  const why = named(s);
  assert.ok(
    why.some(([reason, , , ...files]) => reason === "sensitive-change" && files.includes("A src/billing.ts")),
    JSON.stringify(why),
  );
  assert.ok(
    why.some(([reason, said, who]) => reason === "unassessed" && said === "no-record" && who === WORKER),
    JSON.stringify(why),
  );
  await s.stop();
});

test("a turn with no record that changed nothing is still one nobody can assess", async (t) => {
  const s = await setup(folder(t, "ac-team-untimed-nothing-"));
  const claim = await worked(s);
  s.log(WORKER, "start", { at: undefined });
  await s.poll();
  s.log(WORKER, "end", { at: undefined });
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual([...new Set(found(s).map(([reason, why]) => `${reason} ${why}`))], ["unassessed no-record"]);
  await s.stop();
});

test("a sensitive change or a deletion in the folder outside every turn is the owner's, also over an engine restart; an ordinary change asks nothing", async (t) => {
  for (const [path, restart] of [
    ["notes.txt", false],
    ["src/billing.ts", false],
    ["old-3.txt", false],
    [".env.local", true],
    ["notes.txt", true],
  ] as const) {
    const s = await setup(folder(t, "ac-team-outside-turns-"));
    const claim = await worked(s);
    if (restart) await s.stop();
    if (path === "old-3.txt") s.delete(path);
    else s.write(path, "by nobody we know\n");
    if (restart) s.start();
    const at = `${path} ${restart}`;
    assert.equal(await s.finish(claim), path === "notes.txt" ? "done" : "open", `${at}: ${JSON.stringify(named(s))}`);
    if (path !== "notes.txt") {
      assert.deepEqual(named(s), [["sensitive-change", "files", null, `${{ "src/billing.ts": "A", "old-3.txt": "D", ".env.local": "M" }[path]} ${path}`]], at);
      // What the owner accepts is accepted, and a later change is another thing to accept.
      if (path === ".env.local") s.write(path, "once more\n");
      s.parts.workClaims.clearMark(s.view().task, s.view().mark, "sensitive-change");
      await s.settled();
      s.parts.workClaims.sweep();
      await s.settled();
      assert.deepEqual([s.view().status, named(s).length], path === ".env.local" ? ["open", 1] : ["done", 0], at);
    }
    await s.stop();
  }
});

test("however many files go, in a turn before it was noticed or outside every turn, each of them is kept and shown", async (t) => {
  const many = Array.from({ length: 70 }, (_, i) => `gone/part-${String(i).padStart(2, "0")}.txt`);
  for (const outside of [true, false]) {
    const s = await setup(folder(t, "ac-team-many-"), { files: Object.fromEntries(many.map((path) => [path, "1\n"])) });
    const claim = await worked(s);
    await s.baseline();
    if (!outside) s.log(WORKER, "start");
    await wait(3);
    for (const path of many) s.delete(path);
    if (!outside) {
      await s.poll();
      s.log(WORKER, "end");
    }
    await s.poll();
    assert.equal(await s.finish(claim), "open");
    assert.deepEqual(
      s.view().found.map((f) => [f.reason, f.why, f.files.map((x) => `${x.status} ${x.path}`).sort()]),
      [["sensitive-change", "files", many.map((path) => `D ${path}`)]],
      outside ? "outside every turn" : "in a turn",
    );
    await s.stop();
  }
});

test("a sensitive change is the owner's whoever's turn it was made in, the reviewer's and the leader's too, and names the session when one turn alone covers it", async (t) => {
  for (const session of [REVIEWER, LEAD, OTHER]) {
    const s = await setup(folder(t, "ac-team-others-"));
    const claim = await worked(s);
    await s.baseline(session);
    s.log(session, "start");
    await s.poll();
    s.write("theirs.txt", "ordinary\n");
    s.delete("old-4.txt");
    s.log(session, "end");
    await s.poll();
    assert.equal(await s.finish(claim), "open", session);
    assert.deepEqual(named(s), [["sensitive-change", "files", session, "D old-4.txt"]]);
    assert.equal(
      s.view().found.some((f) => "around" in f),
      false,
      "the turn itself covers it",
    );
    await s.stop();
  }
});

test("a sensitive change made in a turn that is assessed for another task of the run is that task's alone", async (t) => {
  const s = await setup(folder(t, "ac-team-two-tasks-"), { second: true });
  const claim = await worked(s);
  const two = () => s.parts.workClaims.runTasks(s.run).find((w) => w.key === "two")!;
  await s.baseline(OTHER);
  s.log(OTHER, "start");
  await s.poll();
  const theirs = await s.call(OTHER, "claim_task", { task: two().task, offer: two().offer!.id });
  assert.equal(theirs.ok, true, JSON.stringify(theirs));
  s.delete("old-5.txt");
  s.log(OTHER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "done", JSON.stringify(named(s)));
  assert.equal(await s.finish(theirs.claim, two), "open");
  assert.deepEqual(
    two().found.map((f) => [f.reason, f.session, ...f.files.map((x) => x.path)]),
    [["sensitive-change", OTHER, "old-5.txt"]],
  );
  await s.stop();
});

test("work in a session's log outside its recorded turns is unassessed, whatever the folder shows", async (t) => {
  const s = await setup(folder(t, "ac-team-activity-"));
  const claim = await worked(s);
  await wait(2_100);
  s.log(WORKER, undefined, { used: true });
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(
    named(s).map(([reason, why, who]) => [reason, why, who]),
    [["unassessed", "no-record", WORKER]],
  );
  await s.stop();
});

test("a folder a session has left is looked at too, and one that can't be looked at is waited for only so long", async (t) => {
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  const s = await setup(folder(t, "ac-team-moved-"));
  const claim = await worked(s);
  const elsewhere = join(s.project, "inner");
  mkdirSync(elsewhere);
  s.log(WORKER, undefined, { cwd: elsewhere });
  await s.poll();
  s.write("src/billing.ts", "left behind\n");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(named(s), [["sensitive-change", "files", null, "A src/billing.ts"]]);
  await s.stop();

  const l = await setup(folder(t, "ac-team-no-more-looks-"));
  const held = await worked(l);
  const looks = t.mock.method(l.parts.snapshots, "snapshot", async () => {
    throw new Error("The disk is full.");
  });
  assert.equal(await l.finish(held), "open");
  assert.deepEqual([l.view().needsOwner, l.view().waits], [[], "folder"]);
  shift += 25 * 3_600_000;
  // The claim is renewed, so that only the look is late.
  l.parts.db.prepare("UPDATE work_claims SET renewed_at = ?").run(Date.now());
  l.parts.workClaims.sweep();
  await l.settled();
  assert.deepEqual(named(l), [["unassessed", "folder-unread", null]]);
  looks.mock.restore();
  await l.stop();
});

test("with Team off nothing is looked at and nothing is stored", async (t) => {
  const root = folder(t, "ac-team-off-");
  const s = await setup(root, { team: false });
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, s.project), false);
  assert.equal(existsSync(join(s.dataDir, "snapshots")), false, "no snapshot was taken");
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.equal((s.parts.db.prepare("SELECT count(*) AS n FROM turn_changes").get() as { n: number }).n, 1, "a turn is measured as it always was");
  assert.deepEqual(s.checks(), []);
  // Nor in a folder of no project, nor one that isn't there.
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, join(root, "logs")), false);
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, join(root, "nowhere")), false);
  await s.stop();
});

test("Team turned off at any moment of a look, a turn's check or a completion: nothing of Team's is written from then on", async (t) => {
  let [turnOffAt, reached] = [-1, 0];
  let off = () => {};
  quickStore(t, () => {
    if (reached++ === turnOffAt) off();
  });
  const through = async (at: number) => {
    const s = await setup(folder(t, "ac-team-off-meanwhile-"), { files: { "ignored/credentials.json": "one" } });
    const rows = () =>
      (s.parts.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'team%' ORDER BY name").all() as Array<{ name: string }>).map(
        ({ name }) => [
          name,
          ...s.parts.db
            .prepare(`SELECT * FROM ${name}`)
            .all()
            .map((r) => ({ ...r })),
        ],
      );
    let before: ReturnType<typeof rows> | undefined;
    off = () => {
      s.parts.workClaims.setSettings(s.parts.projects.contactPlacement(s.project)!.project!.id, { team: "off" });
      before = rows();
    };
    const { offer, task } = s.view();
    [turnOffAt, reached] = [at, 0];
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const { claim } = await s.call(WORKER, "claim_task", { task, offer: offer!.id });
    s.delete("old-1.txt");
    s.write("ignored/credentials.json", " two");
    s.log(WORKER, "end");
    await s.poll();
    if (!before) await s.finish(claim);
    await s.settled();
    const moments = reached;
    [turnOffAt, reached] = [-1, 0];
    if (before) assert.deepEqual(rows(), before, `turned off at moment ${at}`);
    await s.stop();
    return moments;
  };
  const moments = await through(-1);
  assert.ok(moments > 30, String(moments));
  for (let at = 0; at < moments; at++) await through(at);
});

test("a file deleted at any moment while the rule completes its task is shown to the owner: it keeps the task open, or is a late change of the one just completed", async (t) => {
  let [deleteAt, reached] = [-1, 0];
  let act = () => {};
  const moment = () => {
    if (reached++ === deleteAt) act();
  };
  let blind = () => false;
  quickStore(t, () => {
    if (blind()) throw new Error("not now");
    moment();
  });
  const approved = async (second: false | "after") => {
    const s = await setup(folder(t, "ac-team-last-look-"), { second, moment, files: { "web/page.txt": "one" } });
    // The next task's session works in a folder of its own, so the look at that one shows nothing of this task's.
    const web = join(s.project, "web");
    s.where.set(OTHER, web);
    s.log(OTHER, undefined, { cwd: web });
    const { task } = s.view();
    const status = () => s.parts.workingState.task(task)!.status;
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const claim = await s.claim();
    s.write("work.txt", "done\n");
    s.log(WORKER, "end");
    await s.poll();
    let open: boolean | null = null;
    act = () => {
      open = status() === "open";
      s.delete("old-1.txt");
    };
    return { s, status, finish: () => s.finish(claim), open: () => open };
  };
  const shown = (s: Awaited<ReturnType<typeof setup>>) => [s.view().needsOwner, found(s), s.view().listed?.reason ?? null];
  const late = [["late-change"], [["late-change", "files", "D old-1.txt deleted"]], "late-change"];
  const lateMoments: number[] = [];
  for (const second of [false, "after"] as const) {
    const through = async (at: number) => {
      const { s, status, finish, open } = await approved(second);
      [deleteAt, reached] = [at, 0];
      await finish();
      const moments = reached;
      deleteAt = -1;
      const came = [status(), ...shown(s)];
      const said = `${second}, at moment ${at}: ${JSON.stringify(came)}`;
      if (at < 0) assert.deepEqual(came, ["done", [], [], null], said);
      else if (status() === "open") assert.deepEqual(came.slice(1, 3), [["sensitive-change"], [["sensitive-change", "files", "D old-1.txt deleted"]]], said);
      else if (open()) assert.deepEqual(came, ["done", ...late], said);
      const kind = open() === null ? "none" : !open() ? "after" : status() === "open" ? "kept open" : "late";
      if (second && status() === "done") assert.equal(s.view(1).offer?.to, OTHER);
      await s.stop();
      return { moments, kind };
    };
    const { moments } = await through(-1);
    const kinds: string[] = [];
    for (let at = 0; at < moments; at++) kinds.push((await through(at)).kind);
    assert.deepEqual([...new Set(kinds)].sort(), ["after", "kept open", "late"], kinds.join(", "));
    lateMoments.push(kinds.filter((k) => k === "late").length);

    // The engine stops, or can't look, right after the completion: the look is made once it can be.
    const { s, status, finish } = await approved(second);
    [deleteAt, reached] = [kinds.lastIndexOf("late"), 0];
    blind = () => status() === "done";
    await finish();
    assert.deepEqual([status(), ...shown(s)], ["done", [], [], null]);
    blind = () => false;
    await s.stop();
    s.start();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([status(), ...shown(s)], ["done", ...late], "looked at after the restart");
    s.parts.workClaims.clearMark(s.view().task, s.view().mark, "late-change");
    s.write("work.txt", "more\n");
    s.delete("old-2.txt");
    await s.baseline();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([status(), ...shown(s)], ["done", [], [], null], "what changes from then on isn't about it");
    await s.stop();
  }
  // What is waited for on account of the next task's session comes before that look, so it leaves nothing more to be late.
  assert.equal(lateMoments[1], lateMoments[0]);
});

/**
 * How each client's logs stand and are found: by the client's own discovery, in homes of this test's own. `next` is where
 * a session can go on in a new one.
 */
function clients(t: TestContext) {
  const home = folder(t, "ac-team-homes-");
  const { claudeHome, codexHome, grokHome, dshHome } = config;
  Object.assign(config, { claudeHome: join(home, "claude"), codexHome: join(home, "codex"), grokHome: join(home, "grok"), dshHome: join(home, "dsh") });
  t.after(() => Object.assign(config, { claudeHome, codexHome, grokHome, dshHome }));
  const at = (...path: string[]) => join(home, ...path);
  const logs = at("logs");
  const listed = () => (existsSync(logs) ? readdirSync(logs).map((f) => join(logs, f)) : []);
  const projects = ["claude", "projects"];
  const days = ["codex", "sessions", "2026", "12"];
  type Client = Pick<Agent, "discover"> & { log: (id: string) => string; next: (id: string, n: number) => string };
  const kinds: Record<string, Client> = {
    "one file for each session": {
      discover: claude.discover,
      log: (id) => at(...projects, "C--one", `${id}.jsonl`),
      next: (id, n) => at(...projects, `C--one-${n}`, `${id}.jsonl`),
    },
    "a sub-agent's file": {
      discover: claude.discover,
      log: (id) => at(...projects, "C--one", `${id}.jsonl`),
      next: (id, n) => at(...projects, "C--one", id, "subagents", `agent-${n}.jsonl`),
    },
    "files by the day": {
      discover: codex.discover,
      log: (id) => at(...days, "01", `rollout-2026-12-01T10-00-00-${id}.jsonl`),
      next: (id, n) => at(...days, String(n + 2).padStart(2, "0"), `rollout-2026-12-02T10-00-00-${id}.jsonl`),
    },
    "a file that no name says anything of": { discover: listed, log: (id) => join(logs, `${id}.jsonl`), next: (_id, n) => join(logs, `notes-${n}.jsonl`) },
    "a folder for each session": {
      discover: grok.discover,
      log: (id) => at("grok", "sessions", "C%3A%5Cone", id, "updates.jsonl"),
      next: (id, n) => at("grok", "sessions", `C%3A%5Cone${n}`, id, "updates.jsonl"),
    },
    "a file for each version of the format": {
      discover: deepseek.discover,
      log: (id) => at("dsh", "sessions", "ws", id, "session.v3.jsonl"),
      next: (id, n) => at("dsh", "sessions", "ws", id, `session.v${n + 4}.jsonl`),
    },
    "a file named for another session": {
      discover: claude.discover,
      log: (id) => at(...projects, "C--one", `${id}.jsonl`),
      next: (_id, n) => at(...projects, "C--one", `0f000000-0000-4000-8000-${String(n).padStart(12, "0")}.jsonl`),
    },
  };
  return { kinds, clear: () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

test("a turn that begins in a new log at any moment while the rule completes its task is seen by it, wherever each client keeps its logs: the task stays open, and nothing is offered after it", async (t) => {
  let [actAt, reached] = [-1, 0];
  let act = () => {};
  const moment = () => {
    if (reached++ === actAt) act();
  };
  quickStore(t, moment);
  const { kinds, clear } = clients(t);
  for (const [n, [kind, client]] of Object.entries(kinds).entries()) {
    clear();
    // At every moment for the first four, and at some for those that are found in the same way.
    const step = n < 4 ? 1 : 5;
    const s = await setup(folder(t, "ac-team-new-log-"), { second: "after", moment, client });
    const { task } = s.view();
    const status = () => s.parts.workingState.task(task)!.status;
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const claim = await s.claim();
    s.write("work.txt", "done\n");
    s.log(WORKER, "end");
    await s.poll();
    // One attempt after the other: each time the worker goes on in one more log, a moment later. A log that begins with
    // a turn and has nothing of the ones before it isn't measured, so the owner is asked. Their word starts the next
    // attempt, once that turn is over. (Without its end, another that begins so soon would be a part of the same prompt.)
    for (let at = 0; ; at += step) {
      let open: boolean | null = null;
      if (at) {
        s.log(WORKER, "end");
        await s.poll();
      }
      act = () => {
        open = status() === "open";
        s.logs.set(WORKER, client.next("worker", at));
        s.log(WORKER, "start");
        // As a pass that looks at the open turns does in between: the file is registered, and not read (followTurns).
        if (at % 2) s.parts.engine.discover();
      };
      [actAt, reached] = [at, 0];
      if (at) {
        s.parts.workClaims.clearMark(task, s.view().mark, "unassessed");
        await s.poll();
        s.parts.workClaims.sweep();
        await s.settled();
      } else await s.finish(claim);
      actAt = -1;
      const said = `${kind}, at moment ${at}: ${JSON.stringify([status(), s.view().needsOwner, found(s), s.view(1).offer?.to ?? null])}`;
      if (open) assert.deepEqual([status(), s.view().needsOwner, s.view(1).offer], ["open", ["unassessed"], null], said);
      else {
        assert.deepEqual([status(), s.view(1).offer?.to], ["done", OTHER], said);
        assert.ok(at > 7, said);
        break;
      }
    }
    await s.stop();
  }
});

test("while a folder where logs can stand can't be listed, the rule waits as for a log that can't be read: then the owner is asked, and it completes once it can be", async (t) => {
  quickStore(t, () => {});
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  for (const late of [false, true]) {
    const failing = { now: false, asked: 0 };
    const root = folder(t, "ac-team-unlisted-");
    const log = (id: string) => join(root, "logs", `${id}.jsonl`);
    // The engine's own passes go on with what they can list (findFiles).
    const discover = (sessions?: ReadonlySet<string>) => {
      if (sessions) failing.asked++;
      if (sessions && failing.now) throw new Error("EPERM: operation not permitted, scandir");
      return readdirSync(join(root, "logs")).map((f) => join(root, "logs", f));
    };
    const s = await setup(root, { second: "after", client: { discover, log } });
    const { task } = s.view();
    const status = () => s.parts.workingState.task(task)!.status;
    const pass = async () => {
      s.parts.workClaims.sweep();
      await s.settled();
    };
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const claim = await s.claim();
    s.log(WORKER, "end");
    await s.poll();
    failing.now = true;
    assert.equal(await s.finish(claim), "open");
    assert.deepEqual([s.view().needsOwner, s.view(1).offer, failing.asked > 0], [[], null, true], "it waits, and nothing is offered after it");
    if (late) {
      shift += 23 * 60 * 60_000;
      await s.call(WORKER, "report_progress", { claim, note: "Still here." });
      await pass();
      assert.deepEqual(s.view().needsOwner, []);
      shift += 2 * 60 * 60_000;
      await pass();
      assert.deepEqual([status(), found(s), s.view(1).offer], ["open", [["unassessed", "log-unread"]], null]);
      s.parts.workClaims.clearMark(task, s.view().mark, "unassessed");
      await s.settled();
      assert.equal(status(), "open", "the owner's word is about what they were shown: the history is still to be read");
    }
    failing.now = false;
    if (status() === "open" && s.view().needsOwner.length) s.parts.workClaims.clearMark(task, s.view().mark, "unassessed");
    await pass();
    assert.deepEqual([status(), s.view().needsOwner, s.view(1).offer?.to], ["done", [], OTHER]);
    await s.stop();
  }
});

test("a worktree of another project inside this one, whose .git file is gone, is never taken for this project: not on the card, for no offer and for no look", async (t) => {
  const root = folder(t, "ac-team-no-git-");
  const s = await setup(root, { team: false });
  // Another repository, with its linked worktree inside this project's folder.
  const other = join(root, "other");
  const entry = join(other, ".git", "worktrees", "tree");
  const tree = join(s.project, "tree");
  for (const dir of [join(other, ".git", "objects"), join(other, ".git", "refs"), entry, tree]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(other, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(entry, "commondir"), "../..\n");
  writeFileSync(join(entry, "gitdir"), `${join(tree, ".git")}\n`);
  writeFileSync(join(tree, ".git"), `gitdir: ${entry}\n`);
  const { projects, workClaims, teamPlans, teamRuns, teamBaselines, db } = s.parts;
  projects.register(other);
  const [id, others] = [s.project, other].map((f) => projects.projectNow(f)!);
  assert.equal(projects.projectNow(tree), others);
  workClaims.setSettings(id, { mode: "ask", team: "ask" });
  s.leader = (await workClaims.designate(id, LEAD, TEAM_LEADER)).designation;
  await workClaims.designate(id, REVIEWER, REVIEWS);
  s.run = teamRuns.start(id, { goal: "Ship it.", leader: s.leader }).id;
  s.where.set(WORKER, tree);
  const looks = () =>
    db
      .prepare("SELECT folder FROM team_folder_looks")
      .all()
      .filter((r) => String(r.folder).endsWith("tree")).length;
  assert.equal(await teamBaselines.baselineFor(WORKER, tree), false, "Team is off in the project it is in");

  rmSync(join(tree, ".git"));
  assert.equal(projects.projectNow(tree), id, "by what is there, it is a part of this project");
  const task = { key: "one", title: "One", objective: "Do one.", acceptance: ["done"], dependencies: [], agent: WORKER, reviewer: REVIEWER };
  const plan = { schema: PLAN_SCHEMA, workstream: { create: { name: "Shipping", purpose: "" } }, tasks: [task] };
  assert.equal((await s.call(LEAD, "propose_plan", { run: s.run, designation: s.leader, plan })).ok, true);
  const waiting = teamPlans.waitingFor(s.run)!;
  assert.equal((await teamPlans.card(waiting.id)).sessions.find((x) => x.session === WORKER)?.inProject, null, "the card can't tell");
  await workClaims.readWaiting(teamPlans.named(waiting.id));
  teamPlans.approve(waiting.id, waiting.revision);
  await s.settled();
  assert.deepEqual([s.view().offer, s.view().waits], [null, "session-unread"], "it waits, and nothing is offered there");
  assert.equal(await teamBaselines.baselineFor(WORKER, tree), false);
  await s.settled();
  assert.equal(looks(), 0, "nothing looked at the other project's folder");
  // The setting that counts is the other project's own.
  workClaims.setSettings(others, { mode: "ask", team: "ask" });
  assert.equal(await teamBaselines.baselineFor(WORKER, tree), true);
  assert.equal(looks(), 1);

  // In this project's own folder again, it is offered the task.
  s.where.delete(WORKER);
  workClaims.sweep();
  await s.settled();
  assert.equal(s.view().offer?.to, WORKER);
  await s.stop();
});

test("a folder that can't be looked at after a completion, for as long as a review may stay open, is a late change by itself, once", async (t) => {
  let blind = () => false;
  quickStore(t, () => {
    if (blind()) throw new Error("not now");
  });
  const s = await setup(folder(t, "ac-team-no-last-look-"));
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "done\n");
  s.log(WORKER, "end");
  await s.poll();
  const { task } = s.view();
  blind = () => s.parts.workingState.task(task)!.status === "done";
  assert.equal(await s.finish(claim), "done");
  const pass = async () => {
    s.parts.workClaims.sweep();
    await s.settled();
    return [s.view().needsOwner, found(s), s.view().listed?.reason ?? null];
  };
  assert.deepEqual(await pass(), [[], [], null], "tried again");
  s.parts.db.prepare("UPDATE team_task_work SET completed = json_set(completed, '$.at', json_extract(completed, '$.at') - ?)").run(3 * 24 * 60 * 60_000);
  assert.deepEqual(await pass(), [["late-change"], [["late-change", "folder-unread"]], "late-change"]);
  s.parts.workClaims.clearMark(task, s.view().mark, "late-change");
  assert.deepEqual(await pass(), [[], [], null]);
  await s.stop();
});

test("a run's task that is in another project gathers nothing of what its sessions do", async (t) => {
  quickStore(t, () => {});
  const s = await setup(folder(t, "ac-team-moved-"));
  await s.baseline();
  await s.claim();
  const { task } = s.view();
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...body } = s.parts.workingState.task(task)!;
  s.parts.workingState.update({ ...body, project: null }, revision);
  const rows = () =>
    ["team_task_strays", "team_hold_folders", "team_hold_marks", "team_hold_gaps"].map((name) =>
      s.parts.db
        .prepare(`SELECT * FROM ${name}`)
        .all()
        .map((r) => ({ ...r })),
    );
  const before = rows();
  // Its folder is still looked at for the others of the run: what changes there isn't about this one now.
  s.log(WORKER, "start", { at: undefined });
  s.delete("old-1.txt");
  await s.poll();
  s.log(WORKER, "start", { cwd: join(s.project, "web") });
  await s.poll();
  s.log(WORKER, "end");
  await s.poll();
  await s.parts.teamBaselines.lookAt(task);
  await s.settled();
  assert.deepEqual(rows(), before);
  await s.stop();
});

test("the look through a folder is bounded, passes by dependencies, build output and .git, and follows no link", async (t) => {
  const root = folder(t, "ac-team-watched-");
  const outside = folder(t, "ac-team-outside-");
  writeFileSync(join(outside, ".env"), "far away");
  const put = (path: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "x");
  };
  for (const path of [".env", "a/b/.env.local", "a/server.key", "a/plain.txt", "nested/.git/config", "nested/.env"]) put(path);
  for (const path of ["node_modules/m/.env", "a/dist/.env", "vendor/bundle/.env", "vendor/kept/.env", "a/__pycache__/token.json", ".git/credentials"])
    put(path);
  symlinkSync(outside, join(root, "linked"), "junction");
  const seen = (await watchedFiles(root))!;
  assert.deepEqual([...seen.keys()].sort(), [".env", "a/b/.env.local", "a/server.key", "nested/.env", "vendor/kept/.env"]);
  assert.equal(seen.get(".env"), `1:${statSync(join(root, ".env")).mtimeMs}`, "its size and its time, nothing more");
  // What git tracks and the snapshots leave out is there or not, also in build output. Nothing else there is looked at.
  for (const path of ["a/dist/x.js", "a/dist/deep/data.db", "a/dist/other/y.js", "a/data.DB"]) put(path);
  const tracked = ["a/dist/deep/data.db", "a/dist/.env", "a/data.db", "gone.db", "linked/.env", "nested"];
  const with_ = (await watchedFiles(root, undefined, "", tracked))!;
  assert.deepEqual([...with_].filter(([path]) => !seen.has(path)).sort(), [
    ["a/data.DB", "there"],
    ["a/dist/.env", `1:${statSync(join(root, "a/dist/.env")).mtimeMs}`],
    ["a/dist/deep/data.db", "there"],
  ]);
  assert.equal([...seen].filter(([path, state]) => with_.get(path) !== state).length, 0);
  assert.equal(await watchedFiles(root, { entries: 5, ms: 10_000 }), null, "too much of it");
  assert.equal(await watchedFiles(root, { entries: 1000, ms: -1 }), null, "too slow");
  assert.equal(await watchedFiles(join(root, "nowhere")), null, "a folder that isn't there");
  for (const path of ["id_rsa", "keys/id_ed25519.pub", "cert.PEM", "a/server.key", "x.pfx", "x.p12"])
    assert.equal(sensitiveConcern(path), "authorization", path);
  for (const path of ["src/keyboard.ts", "docs/id_rules.md"]) assert.equal(sensitiveConcern(path), null, path);
});

test("tidying the store leaves the states that are still compared with, and drops them once they aren't", async (t) => {
  const root = folder(t, "ac-team-tidy-");
  const project = join(root, "project");
  mkdirSync(project);
  const shots = () => new WorkspaceSnapshots(join(root, "data"));
  const store = shots();
  writeFileSync(join(project, "a.txt"), "one\n");
  const first = await store.snapshot(project);
  rmSync(join(project, "a.txt"));
  writeFileSync(join(project, "b.txt"), "two\n");
  const second = await store.snapshot(project);
  store.keep(project, [first]);
  store.tidy(project);
  await store.settled();
  const changed = await store.changed(project, first, second);
  assert.deepEqual(changed.map((f) => `${f.status} ${f.path}`).sort(), ["A b.txt", "D a.txt"]);
  // Tidied at most every few hours: another store on the same folder stands in for a later time.
  const later = shots();
  later.tidy(project);
  await later.settled();
  await assert.rejects(later.changed(project, first, second));
});

test("the store of a checkout looked at only for sessions further in is tidied too, but not while a turn is measured there", async (t) => {
  quickStore(t, () => {});
  const tidied: string[] = [];
  t.mock.method(WorkspaceSnapshots.prototype, "tidy", (cwd: string) => void tidied.push(cwd));
  const s = await setup(folder(t, "ac-team-tidy-inner-"), { files: { "web/page.ts": "one\n" }, where: { [WORKER]: "web" } });
  const turn = async () => {
    s.log(WORKER, "start");
    await s.poll();
    s.log(WORKER, "end");
    await s.poll();
  };
  const [root, inner] = [s.project, join(s.project, "web")];
  s.log(OTHER, "start");
  await turn();
  assert.deepEqual(tidied.splice(0), [inner], "another session's turn is measured at the root");
  s.log(OTHER, "end");
  await s.poll();
  assert.deepEqual(tidied.splice(0), [root], "by that turn's own measurement");
  await turn();
  assert.deepEqual(tidied.splice(0).sort(), [root, inner].sort());
  await s.stop();
});

test("a message handed over to a session, an agent's or the owner's, is preceded by a look, so the turn it starts needs no owner", async (t) => {
  const s = await setup(folder(t, "ac-team-handoff-"));
  const agent = s.parts.integrations.get("test")!;
  const works = async () => {
    await wait(3);
    s.log(WORKER, "start");
    await s.poll();
    s.write("work.txt", "more\n");
    s.log(WORKER, "end");
    await s.poll();
  };
  assert.equal((await agent.delivery!.dispatch("worker", { id: "m1", text: "Go on." }, { mayWake: false })).state, "queued");
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.log(WORKER, "end");
  await s.poll();
  // Another engine, so no look from before is left.
  await s.stop();
  s.start();
  assert.deepEqual(await s.parts.integrations.get("test")!.replies!.send("worker", "Go on."), { id: "sent" });
  await works();
  assert.deepEqual(s.handed, ["worker", "worker"]);
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["complete", "complete"],
  );
  assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
  await s.stop();
});

test("with Team off in its project a message waits for nothing: no look, no promise to wait for, and no folder placed when Team is off everywhere", async (t) => {
  const s = await setup(folder(t, "ac-team-handoff-off-"), { team: false });
  const placed = t.mock.method(s.parts.projects, "contactPlacement");
  assert.equal(s.parts.integrations.beforeHandoff!("test", "worker"), undefined);
  assert.equal(placed.mock.callCount(), 0);
  await s.parts.integrations.get("test")!.delivery!.dispatch("worker", { id: "m1", text: "Go on." }, { mayWake: false });
  // On in another project, it stays as it was in this one.
  const elsewhere = folder(t, "ac-team-elsewhere-");
  s.parts.projects.register(elsewhere);
  s.parts.workClaims.setSettings(s.parts.projects.contactPlacement(elsewhere)!.project!.id, { mode: "ask", team: "ask" });
  assert.equal(s.parts.integrations.beforeHandoff!("test", "worker"), undefined);
  assert.equal(s.parts.integrations.beforeHandoff!("test", "nobody"), undefined, "a session with no known folder");
  assert.equal(existsSync(join(s.dataDir, "snapshots")), false);
  await s.stop();
});

test("a moment when the folder's project can't be read is not Team turned off: a turn keeps its baseline, and the completion waits", async (t) => {
  const s = await setup(folder(t, "ac-team-unplaced-"));
  const { projects } = s.parts;
  const [placed, place] = [projects.onlyProject.bind(projects), projects.onlyPlace.bind(projects)];
  /** What a locked .git file answers. */
  const unreadable = (on: boolean) => {
    projects.onlyProject = on ? () => undefined : placed;
    projects.onlyPlace = on ? () => undefined : place;
  };
  const claim = await s.claim();
  await s.baseline();
  unreadable(true);
  s.log(WORKER, "start");
  await s.poll();
  unreadable(false);
  s.write("notes.txt", "more\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.deepEqual(s.checks(), [{ state: "complete", files: "[]" }]);
  unreadable(true);
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual([s.view().waits, s.view().needsOwner, s.view().found], ["folder", [], []]);
  unreadable(false);
  s.parts.workClaims.sweep();
  await s.settled();
  assert.equal(s.parts.workingState.task(s.view().task)!.status, "done", JSON.stringify(s.view().found));
  await s.stop();
});

test("an engine stopped between a message and its turn: the look from before is still the turn's baseline, and nothing is asked of the owner", async (t) => {
  const s = await setup(folder(t, "ac-team-restart-"));
  const claim = await s.claim();
  assert.equal(await s.baseline(), true);
  await s.stop();
  await wait(5);
  s.start();
  s.log(WORKER, "start");
  await s.poll();
  s.write("notes.txt", "more\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.deepEqual(s.checks(), [{ state: "complete", files: "[]" }]);
  assert.equal(await s.finish(claim), "done", JSON.stringify(s.view().found));
  await s.stop();
});

test("after a restart a sensitive change made before the turn was noticed is still seen against the look the earlier engine made", async (t) => {
  const s = await setup(folder(t, "ac-team-restart-seen-"));
  const claim = await s.claim();
  await s.baseline();
  await s.stop();
  await wait(5);
  s.start();
  s.log(WORKER, "start");
  s.write(".env.local", "B=2\n");
  await s.poll();
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(
    s.view().found.map((f) => [f.reason, f.files.map((x) => `${x.status} ${x.path}`)]),
    [["sensitive-change", ["M .env.local"]]],
  );
  await s.stop();
});

test("an earlier engine's look is before a turn only where the session's log shows it: a mark that may have been written before the look has no baseline, whatever its time says", async (t) => {
  const s = await setup(folder(t, "ac-team-restart-order-"));
  const claim = await s.claim();
  // Written before the look and not read by then. The clock is wrong: it says the turn began after it.
  s.log(WORKER, "start", { at: Date.now() + 1_500 });
  await s.baseline();
  s.write("notes.txt", "more\n");
  await s.stop();
  await wait(1_600);
  // The engine's own beginning is no help either, set back as its clock was.
  const real = Date.now;
  t.mock.method(Date, "now", () => real() - 1_500);
  s.start();
  t.mock.reset();
  await s.settled();
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(
    s.view().found.map((f) => [f.reason, f.why, f.session]),
    [["unassessed", "no-baseline", WORKER]],
  );
  await s.stop();
});

test("a turn the engine stopped in is one finding, not one for each of its measurements", async (t) => {
  const s = await setup(folder(t, "ac-team-cut-off-"));
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  s.write("notes.txt", "more\n");
  await s.stop();
  s.start();
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(s.view().found, [{ reason: "unassessed", why: "not-measured", session: WORKER, files: [] }]);
  await s.stop();
});

test("the last looks are kept for a bounded number of folders, with sizes and times and nothing of what a file says", async (t) => {
  const s = await setup(folder(t, "ac-team-kept-"));
  const many = Array.from({ length: 130 }, (_, i) => `c:\\gone\\${i}`);
  const put = s.parts.db.prepare("INSERT INTO team_folder_looks(folder, tree, left_out, logs, at) VALUES (?, 'x', '{}', '{}', ?)");
  for (const [i, name] of many.entries()) put.run(name, i);
  await s.baseline();
  const rows = s.parts.db.prepare("SELECT folder, left_out, logs FROM team_folder_looks ORDER BY at DESC").all() as Array<Record<string, string>>;
  assert.equal(rows.length, 100);
  assert.equal(rows[0].folder, s.project.toLowerCase());
  assert.deepEqual(Object.keys(JSON.parse(rows[0].left_out)), [".env.local"]);
  assert.match(JSON.parse(rows[0].left_out)[".env.local"], /^4:[\d.]+$/);
  assert.equal(Object.keys(JSON.parse(rows[0].logs)).length, 4);
  await s.stop();
});

test("a session that goes into a folder of its project is still seen through the looks at the project: ordinary work asks nothing, and a sensitive change is found once", async (t) => {
  for (const sensitive of [false, true]) {
    const s = await setup(folder(t, "ac-team-inner-"));
    const claim = await s.claim();
    mkdirSync(join(s.project, "web"));
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    s.log(WORKER, undefined, { cwd: join(s.project, "web") });
    await s.poll();
    s.write("web/page.ts", "export {};\n");
    if (sensitive) s.write("web/src/billing.ts", "export {};\n");
    s.log(WORKER, "end", { cwd: join(s.project, "web") });
    await s.poll();
    assert.equal(await s.finish(claim), sensitive ? "open" : "done", JSON.stringify(s.view().found));
    assert.deepEqual(
      s.view().found.map((f) => [f.reason, f.session, f.files.map((x) => `${x.status} ${x.path}`)]),
      sensitive ? [["sensitive-change", WORKER, ["A web/src/billing.ts"]]] : [],
    );
    await s.stop();
  }
});

test("a session that works in a folder of its project: each path is judged from the repository's root, or without one from the project's folder, and what changes elsewhere in the checkout counts", async (t) => {
  type Change = (s: Awaited<ReturnType<typeof setup>>) => void;
  const cases: Array<[where: string, change: Change, needs: string[]]> = [
    ["billing", (s) => s.write("billing/ledger.ts", "two\n"), ["M billing/ledger.ts billing"]],
    ["billing/src", (s) => s.write("billing/src/rates.ts", "one\n"), ["A billing/src/rates.ts billing"]],
    ["web", (s) => s.write("billing/ledger.ts", "two\n"), ["M billing/ledger.ts billing"]],
    ["web", (s) => s.delete("old-1.txt"), ["D old-1.txt deleted"]],
    ["web", (s) => s.write(".env.local", "B=2\n"), ["M .env.local authorization"]],
    ["web", (s) => (s.write("web/page.ts", "two\n"), s.write("work.txt", "done\n")), []],
  ];
  const files = { "billing/ledger.ts": "one\n", "billing/src/a.ts": "a\n", "web/page.ts": "one\n" };
  const places = [
    { files, repository: "project" },
    { files },
    // The project is a registered folder inside the repository: its paths are still judged from the repository's root.
    { files: { "ledger.ts": "one\n", "web/page.ts": "one\n" }, at: "repo/billing", repository: "repo" },
  ];
  for (const [i, place] of places.entries()) {
    // The first of them is looked at with git itself.
    if (i === 1) quickStore(t, () => {});
    for (const [where, change, needs] of place.at ? cases.slice(-1) : cases) {
      const s = await setup(folder(t, "ac-team-inner-"), { ...place, where: { [WORKER]: where } });
      const claim = await s.claim();
      await s.baseline();
      s.log(WORKER, "start");
      await s.poll();
      change(s);
      await wait(2); // a turn is measured when it goes on past the moment its first snapshot was taken
      s.log(WORKER, "end");
      await s.poll();
      const named = place.at ? ["M billing/web/page.ts billing", "A billing/work.txt billing"] : needs;
      const said = `${place.at ?? "project"}, ${place.repository ? "a repository" : "no repository"}, ${where}: ${JSON.stringify(found(s))}`;
      assert.equal(await s.finish(claim), named.length ? "open" : "done", said);
      assert.deepEqual(
        s.view().found.map((f) => [f.reason, f.why, f.session, f.around ?? false, f.files.map((x) => `${x.status} ${x.path} ${x.concern}`).sort()]),
        named.length ? [["sensitive-change", "files", WORKER, false, [...named].sort()]] : [],
        said,
      );
      await s.stop();
    }
  }
});

test("a turn with no look before it has its own measured files judged from the repository's root all the same", async (t) => {
  const blind = t.mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => {
    throw new Error("not now");
  });
  const s = await setup(folder(t, "ac-team-inner-blind-"), {
    files: { "billing/ledger.ts": "one\n" },
    repository: "project",
    where: { [WORKER]: "billing" },
  });
  blind.mock.restore();
  s.log(WORKER, "start");
  await wait(3);
  s.parts.workClaims.sweep();
  await s.settled();
  await s.poll();
  const claim = await s.claim();
  s.write("billing/ledger.ts", "two\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  const named = s
    .view()
    .found.flatMap((f) => (f.reason === "sensitive-change" ? [[f.session, ...f.files.map((x) => `${x.status} ${x.path} ${x.concern}`)]] : []));
  assert.deepEqual(
    named,
    [
      [null, "M billing/ledger.ts billing"],
      [WORKER, "M billing/ledger.ts billing"],
    ],
    "by the looks before and after it, and by the turn's own measurement",
  );
  s.parts.workClaims.clearMark(s.view().task, s.view().mark, "unassessed");
  await s.settled();
  assert.deepEqual([s.view().needsOwner, s.parts.workingState.task(s.view().task)!.status], [["sensitive-change"], "open"]);
  await s.stop();
});

test("a sensitive change while two sessions work in different folders of one checkout is named as nobody's", async (t) => {
  quickStore(t, () => {});
  const files = { "billing/ledger.ts": "one\n", "web/page.ts": "one\n" };
  for (const beside of [true, false]) {
    const s = await setup(folder(t, "ac-team-beside-"), { files, repository: "project", where: { [WORKER]: "web", [OTHER]: "billing" } });
    const claim = await s.claim();
    await s.baseline();
    s.log(WORKER, "start");
    if (beside) s.log(OTHER, "start");
    await s.poll();
    s.write("billing/ledger.ts", "two\n");
    s.write("web/page.ts", "two\n");
    if (beside) s.log(OTHER, "end");
    s.log(WORKER, "end");
    await s.poll();
    assert.equal(await s.finish(claim), "open");
    assert.deepEqual(
      s.view().found.map((f) => [f.reason, f.session, f.files.map((x) => x.path)]),
      [["sensitive-change", beside ? null : WORKER, ["billing/ledger.ts"]]],
      `beside another: ${beside}`,
    );
    await s.stop();
  }
});

test("however a task becomes free, its session's folder is looked at right before the offer: what was deleted before isn't about it", async (t) => {
  quickStore(t, () => {});
  type Engine = Awaited<ReturnType<typeof setup>>;
  const revise = (s: Engine, n: number, changes: Record<string, unknown>) => {
    const { schema, revision, createdAt, updatedAt, ...input } = s.parts.workingState.task(s.view(n).task)! as unknown as Record<string, unknown>;
    s.parts.workingState.update({ ...input, ...changes }, revision);
  };
  const approve = (s: Engine, n: number) => s.parts.teamRuns.approveTask(s.view(n).task, s.parts.workingState.task(s.view(n).task)!.revision);
  const propose = async (s: Engine) => {
    const claim = await s.claim();
    const { revision } = s.view();
    const report = { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] };
    const made = await s.call(WORKER, "report_progress", { claim, proposal: { revision, evidence: [{ label: "check", ref: "ran it" }], report } });
    return made.proposal as string;
  };
  const ways: Array<[string, (s: Engine) => Promise<() => unknown>]> = [
    [
      "the owner confirms the one it waits for",
      async (s) => {
        const proposal = await propose(s);
        // As the page shows it, and once more with what their own look found: the deletion is about that one. No turn
        // of its worker is recorded here.
        return async () => {
          const press = () => s.parts.workClaims.confirmProposal(proposal, s.view().proposal!.shown);
          assert.equal((await press()).reason, "changed-since-shown");
          assert.deepEqual(
            s.view().found.map((f) => [f.why, f.files.map((x) => x.path)]),
            [
              ["files", ["old-1.txt"]],
              ["no-turns", []],
            ],
          );
          assert.equal((await press()).state, "confirmed");
        };
      },
    ],
    ["the owner marks that one done", async (s) => () => revise(s, 0, { status: "done", evidence: [{ label: "seen", ref: "mine" }] })],
    [
      "the owner takes the dependency out and approves the task as it stands",
      async (s) => () => {
        revise(s, 1, { dependencies: [] });
        approve(s, 1);
      },
    ],
    [
      "the one it waited for was cancelled, and the owner takes it out",
      async (s) => {
        revise(s, 0, { status: "cancelled" });
        return () => {
          revise(s, 1, { dependencies: [] });
          approve(s, 1);
        };
      },
    ],
    [
      "another session is named for it",
      async (s) => {
        revise(s, 0, { status: "done", evidence: [{ label: "seen", ref: "mine" }] });
        return () => s.parts.teamRuns.setAgent(s.view(1).task, REVIEWER);
      },
    ],
  ];
  for (const [way, prepare] of ways)
    for (const read of [false, true]) {
      const s = await setup(folder(t, "ac-team-freed-"), { second: "after" });
      const act = await prepare(s);
      if (!way.startsWith("another")) await s.settled();
      s.delete("old-1.txt");
      if (read) await s.parts.workClaims.readWaiting();
      await act();
      await s.settled();
      const said = `${way}${read ? ", after a reading" : ""}`;
      assert.equal(s.view(1).offer?.state, "pending", said);
      const { to, id } = s.view(1).offer!;
      const { claim } = await s.call(to, "claim_task", { task: s.view(1).task, offer: id });
      await s.baseline(to);
      s.log(to, "start");
      await s.poll();
      s.write("two.txt", "done\n");
      s.log(to, "end");
      await s.poll();
      const status = to === REVIEWER ? null : await s.finish(claim, () => s.view(1));
      assert.deepEqual([status, s.view(1).found], [to === REVIEWER ? null : "done", []], said);
      await s.stop();
    }
});

/** The next so many looks at a folder fail. A turn's own measurement isn't one. */
function failingLooks(t: TestContext) {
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

/** `begins` is awaited as each look at a folder begins, with that folder. */
function beginLooks(t: TestContext, begins: (key: string) => Promise<unknown>) {
  const made = TeamBaselines.prototype as unknown as { take(folder: string, key: string): Promise<unknown> };
  const { take } = made;
  t.mock.method(made, "take", async function (this: typeof made, folder: string, key: string) {
    await begins(key);
    return take.call(this, folder, key);
  });
}

/** A session takes the task it is offered, writes one file in a turn, and it is approved: how the task stands then, and what was found about it. */
async function does(s: Awaited<ReturnType<typeof setup>>, n: number, file: string, first: () => void = () => {}) {
  const claim = await turnOn(s, n, file);
  first();
  return [await s.finish(claim, () => s.view(n)), s.view(n).found];
}

/** A session takes the task it is offered and writes one file in a turn: its claim. */
async function turnOn(s: Awaited<ReturnType<typeof setup>>, n: number, file: string): Promise<string> {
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
function afterCommits(s: Awaited<ReturnType<typeof setup>>, ends = false): string[] {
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

// docs/adr/0007-team-coordination-loop.md, "Offers": "That transaction is the plan's approval, the completion of the
// task's last unfinished dependency, or the end of another of that session's claims or offers." The look at the next
// session's folders that an offer rests on is made with the look at the completed task's own, so the commit that sets
// the task to Done holds the offer: an engine that stops right after it leaves both.
for (const [name, options, after] of [
  [
    "one worker with two tasks that wait for the first",
    { also: [2, 3].map((n) => ({ key: `task-${n}`, agent: WORKER, after: ["one"] })) },
    ["open:1 open:0 open:0", "done:1 open:1 open:1"],
  ],
  ["two workers in one folder", { second: "after" }, ["open:1 open:0", "done:1 open:1"]],
  ["two workers in two folders", { second: "after", tree: true, repository: "project", where: { [OTHER]: "../tree" } }, ["open:1 open:0", "done:1 open:1"]],
] as const)
  test(`the commit that completes a task holds the offer of what waited for it: ${name}`, async (t) => {
    quickStore(t, () => {});
    const s = await setup(folder(t, "ac-team-same-commit-"), options as Parameters<typeof setup>[1]);
    const states = afterCommits(s);
    // What is deleted where the next task's session works, before the completion, isn't about the next task: that
    // folder is looked at before the offer all the same.
    const elsewhere = "tree" in options;
    assert.deepEqual(await does(s, 0, "one.txt", () => elsewhere && s.delete("../tree/old-1.txt")), ["done", []]);
    assert.deepEqual(states, after);
    assert.deepEqual(await does(s, 1, elsewhere ? "../tree/two.txt" : "two.txt"), ["done", []]);
    await s.stop();
  });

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

/** Numbers that look random and are the same on every run: a failure names its seed. */
function seeded(seed: number) {
  let x = seed * 2654435761 + 1;
  const next = () => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((x ^ (x >>> 13)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
}

/** Each is a real engine, folder and git store, so only a few run here. */
const SEEDS = 16;
/** Sequences beyond those in which whoever has to do with the task visits two other checkouts in a turn, and returns. */
const VISITS = 4;
/** And those in which all that goes is a file git tracks and the snapshots leave out. */
const DATABASES = 2;
/** Where each of the two sessions works: the project's own folder, folders in it, a linked worktree beside it and a folder in that. */
const PLACES = ["project", "project/web", "project/billing", "tree", "tree/web"];
const ANY = [
  ...["baseline", "baseline", "start", "start", "claim", "claim", "poll", "poll", "change", "delete", "left out", "end", "untimed", "clock", "stop"],
  ...["put back", "put back", "goes", "look fails", "database"],
];
/** The snapshots leave it out, and git tracks it: it can change, and not go. */
const DATABASE = "data/catalog.sqlite";
const HANDS = ["refuse", "give back", "hand over", "hand over"];

test("whatever the order of offers, refusals, hand-overs, moves, looks made and failed, marks, reads, new logs, changes also put back, clock steps and engine stops: a sensitive change or a deletion while the task is offered or held, in anyone's turn or in none, never completes it without the owner", async (t) => {
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  const ends = { done: 0, unassessed: 0, files: 0 };
  const seen = {
    offered: 0,
    held: 0,
    handed: 0,
    others: 0,
    nobodys: 0,
    untimed: 0,
    inside: 0,
    outside: 0,
    tree: 0,
    putBack: 0,
    moved: 0,
    failed: 0,
    unread: 0,
    visited: 0,
    database: 0,
    newLog: 0,
    newLogLate: 0,
  };
  const looks = failingLooks(t);
  for (let seed = 1; seed <= SEEDS + VISITS + DATABASES; seed++) {
    const database = seed > SEEDS + VISITS;
    const visits = seed > SEEDS && !database;
    const { next, pick } = seeded(seed);
    /** For the logs alone, so that all the rest of a sequence is what it is without them. */
    const logs = seeded(seed + 1000);
    let during = () => {};
    shift = looks.fails = 0;
    const root = folder(t, "ac-team-orders-");
    const at = new Map([WORKER, OTHER].map((session) => [session, pick(PLACES)]));
    const s = await setup(root, {
      files: { "web/page.ts": "one\n", "web/old.txt": "old\n", "billing/ledger.ts": "one\n", [DATABASE]: "one\n" },
      repository: "project",
      tree: true,
      where: Object.fromEntries([...at].map(([session, place]) => [session, join("..", place)])),
      moment: () => during(),
    });
    s.moves = next() < 0.6 || visits;
    if (visits) git(s.project, "worktree", "add", "-q", "--detach", "../other");
    // A quarter of them have no clock step, no stop, no turn over at once and nothing sensitive: they show that the rule does complete. In
    // another quarter one act alone needs the owner, so nothing else can hide that it was missed.
    const [calm, lone] = [seed % 4 === 0 && !visits && !database, seed % 4 === 1 || visits || database];
    const needs: string[] = [];
    const did: string[] = [];
    const inTurn = new Set<string>();
    /** What was deleted in a checkout visited, and is put back once the turn is over. */
    const later: Array<() => void> = [];
    let running = true;
    let old = 0;
    let sensitive = false;
    /** Who has to do with the task: whoever it is offered to, or whoever holds it. Kept for while the engine is down. */
    let whose = { by: "", held: false };
    const look = () => {
      const v = s.view();
      whose = v.claim?.state === "active" ? { by: v.claim.session, held: true } : { by: v.offer?.state === "pending" ? v.offer.to : "", held: false };
      return v;
    };
    look();
    /** The place its client has a session in by now, where the log of it still names another. */
    const gone = new Map<string, string>();
    /**
     * The checkout of whoever has to do with the task: what changes in the other one is about somebody else. For a
     * session that is by now elsewhere than its log says, either.
     */
    const checkout = () => {
      const now = gone.get(whose.by);
      return (now && next() < 0.6 ? now : (at.get(whose.by) ?? "project")).split("/")[0];
    };
    const changes = (path: string, how: "delete" | "write", where = checkout()) => {
      const file = join("..", where, path);
      if (how === "write") s.write(file, `${did.length}\n`);
      else if (existsSync(join(s.project, file))) s.delete(file);
      else return false;
      if (whose.by && how === "delete") seen[`${where}/${path}`.startsWith(`${at.get(whose.by)}/`) ? "inside" : "outside"]++;
      if (whose.by && where === "tree") seen.tree++;
      if (whose.by && gone.has(whose.by) && where === gone.get(whose.by)!.split("/")[0] && where !== at.get(whose.by)!.split("/")[0]) seen.moved++;
      return true;
    };
    /** The owner names a session for the task, and it is offered to it. */
    const name = async (session: string) => {
      await s.parts.workClaims.readWaiting([session]);
      s.parts.teamRuns.setAgent(s.view().task, session);
      await s.settled();
    };
    const step = async (act: string, session = pick([WORKER, WORKER, OTHER])) => {
      const note = act === "baseline" || act === "start" || act === "end" ? `${act} ${session.slice(5)}` : act;
      const goes = logs.pick([WORKER, OTHER]);
      // (A turn whose end stands in another log than its start isn't measured, and is the owner's.)
      if (logs.next() < 0.15 && !(calm && inTurn.has(goes))) {
        s.goesOn(goes);
        did.push(`${goes.slice(5)} goes on in a new log`);
        seen.newLog++;
      }
      if (act === "baseline" && running) {
        // Most are waited for, as a delivery does. A turn can begin before one is finished all the same.
        if (calm || next() < 0.8) await s.baseline(session);
        else void s.parts.teamBaselines.baselineFor(session, s.project);
      } else if (act === "start" && !inTurn.has(session)) {
        s.log(session, "start");
        inTurn.add(session);
      } else if (act === "end" && inTurn.has(session)) {
        if (calm) await wait(2);
        s.log(session, "end");
        inTurn.delete(session);
        await wait(2);
      } else if (act === "poll" && running) {
        // (A turn that is over before its first snapshot was taken isn't measured, and is the owner's.)
        if (next() < 0.7 || calm) await s.poll();
        else s.parts.engine.poll();
      } else if (act === "claim" && running && look().offer?.state === "pending") await s.claim();
      else if (act === "refuse" && running && look().offer?.state === "pending") await s.call(whose.by, "release_task", { offer: s.view().offer!.id });
      else if (act === "give back" && running && look().claim?.state === "active")
        await s.call(whose.by, "release_task", { claim: s.view().claim!.id, reason: "Not now." });
      else if (act === "hand over" && running) {
        const to = s.view().reservedFor === WORKER ? OTHER : WORKER;
        const claim = look().claim;
        if (claim?.state === "active") s.parts.workClaims.revokeClaim(claim.id);
        await name(to);
        seen.handed++;
      } else if (act === "change") {
        const where = checkout();
        const path = pick(["work.txt", "web/page.ts", DATABASE]);
        // Written again after it went, before any look, it was never seen to be gone.
        changes(path !== DATABASE || existsSync(join(s.project, "..", where, path)) ? path : "work.txt", "write", where);
      } else if (act === "delete" || act === "left out") {
        const inWeb = next() < 0.2 && changes("web/old.txt", "delete");
        const other = act === "delete" ? `old-${old}.txt` : pick([".env.local", "ignored/credentials.json", "keys/server.key", "billing/ledger.ts"]);
        const path = act === "delete" && inWeb ? "web/old.txt" : other;
        if (act === "left out") changes(path, "write");
        else if (!inWeb && changes(path, "delete")) old++;
        if (whose.by) {
          sensitive = true;
          needs.push(path);
          seen[inTurn.has(whose.by) ? (whose.held ? "held" : "offered") : inTurn.size ? "others" : "nobodys"]++;
        }
      } else if (act === "database") {
        if (!changes(DATABASE, "delete")) return;
        if (whose.by) {
          sensitive = true;
          needs.push(DATABASE);
          seen.database++;
        }
      } else if (act === "put back") {
        // Gone, seen by a look on the way to somebody there, and back again. That is no look at a session's folder
        // where the engine can't tell where its client has it.
        const [where, by] = [checkout(), whose.by];
        const path = `old-${old++}.txt`;
        const file = join(s.project, "..", where, path);
        const said = readFileSync(file);
        if (!by || !running) return;
        s.delete(join("..", where, path));
        const looked = await s.parts.teamBaselines.baselineFor(pick([WORKER, OTHER]), join(s.project, "..", where));
        writeFileSync(file, said);
        if (looked) {
          sensitive = true;
          needs.push(path);
          seen.putBack++;
        }
      } else if (act === "visits") {
        // Its client has it in a second and a third checkout, one after the other, and back where it was. In one of them
        // the file is put back before it leaves, which a message there sees, and in the other after the turn's end.
        const home = s.now.get(session);
        const own = (gone.get(session) ?? at.get(session)!).split("/")[0];
        const [first, second] = ["project", "tree", "other"].filter((place) => place !== own);
        for (const [place, now] of [
          [first, seed % 2 === 0],
          [second, seed % 2 !== 0],
        ] as const) {
          s.now.set(session, join(s.project, "..", place));
          await s.baseline(session);
          const path = `old-${old++}.txt`;
          const file = join(s.project, "..", place, path);
          const said = readFileSync(file);
          rmSync(file);
          if (now) {
            await s.baseline(session);
            writeFileSync(file, said);
          } else later.push(() => writeFileSync(file, said));
          needs.push(path);
          seen.visited++;
        }
        if (home) s.now.set(session, home);
        else s.now.delete(session);
        sensitive = true;
      } else if (act === "goes" && !gone.has(session) && (s.moves || whose.by !== session)) {
        // Where a client can't tell it at any time, its sessions stay where they were listed. The engine learns of it
        // before the session does anything there.
        gone.set(session, pick(PLACES));
        s.now.set(session, join(s.project, "..", gone.get(session)!));
        if (running) {
          s.parts.workClaims.sweep();
          await s.baseline(session);
        }
      } else if (act === "look fails") {
        looks.fails++;
        seen.failed++;
      } else if (act === "untimed" && !inTurn.has(whose.by) && whose.by) {
        // A whole turn whose marks tell no time.
        for (const phase of ["start", "end"] as const) s.log(whose.by, phase, { at: undefined });
        sensitive = true;
        seen.untimed++;
      } else if (act === "clock") {
        const by = pick([-60_000, -3_000, -400, 5_000]);
        shift += by;
        did.push(`by ${by}`);
      } else if (act === "stop") {
        if (running) await s.stop();
        else s.start();
        running = !running;
      } else return;
      did.push(note);
      if (running) look();
    };
    if (calm) {
      // With one hand-over in half of them, after a turn of the first session that changed something harmless.
      // Once nobody has to do with the task a file goes, and the first look before the next offer fails.
      const early = ["baseline", "start", "change", "poll", "end", "poll", "refuse", "baseline", "delete", "look fails", "hand over"];
      if (seed % 8) for (const act of early) await step(act, WORKER);
      const by = whose.by;
      for (const act of ["baseline", "start", pick(["poll", "change"]), "claim", "change", "poll", "change", "end"]) await step(act, by);
    } else if (lone) {
      // Offered to the first session, or to the other one, which its client has somewhere else by then.
      if (seed % 8 === 1) for (const act of ["baseline", "refuse", "baseline", "goes", "hand over"]) await step(act, act === "goes" ? OTHER : WORKER);
      const by = whose.by;
      const acts = ["baseline", "start", "poll", pick(["poll", "change"]), "claim", "change", "poll", "change", "end"];
      const one = database ? "database" : pick(["put back", "put back", "delete", "left out"]);
      acts.splice((visits ? 2 : 3) + Math.floor(next() * (visits ? 7 : 5)), 0, visits ? "visits" : one);
      for (const act of acts) await step(act, by);
      if (visits) await s.poll();
      for (const back of later) back();
    } else {
      const acts = seed % 2 ? ANY : [...ANY, ...HANDS];
      for (let i = 0; i < 18; i++) await step(pick(acts));
      if (!running) await step("stop");
      if (next() < 0.4) {
        // No look can be made for a time: nobody is offered the task, and the owner is shown why.
        looks.fails = Number.POSITIVE_INFINITY;
        await step("hand over");
        for (const later of [0, 11 * 60_000]) {
          shift += later;
          s.parts.workClaims.sweep();
          await s.settled();
        }
        const v = s.view();
        assert.deepEqual([v.offer, v.claim?.state === "active", v.listed?.reason], [null, false, "folder-unread"], `seed ${seed}: ${did.join(", ")}`);
        seen.unread++;
      }
      looks.fails = 0;
      s.parts.workClaims.sweep();
      await s.settled();
      look();
      if (!whose.by) await step("hand over");
      // Always one more act in a turn of the session it is offered to or held by, at any distance from the marks and the
      // reads around it.
      const by = whose.by;
      // In some, the other session does it, in a turn of its own that is no part of this task.
      if (next() < 0.4)
        for (const act of ["start", pick(["poll", "change"]), pick(["delete", "left out"]), "end"]) await step(act, by === WORKER ? OTHER : WORKER);
      if (!inTurn.has(by) && next() < 0.7) await step("baseline", by);
      const between = [pick(["poll", "change", "clock"]), pick(["delete", "left out", "change"]), pick(["poll", "change"])];
      for (const act of ["start", ...between, "claim", "end"]) await step(act, by);
      // Nothing is completed while anybody's turn is open.
      for (const other of [...inTurn]) await step("end", other);
      if (next() < 0.4 && look().claim?.state === "active") for (const act of ["poll", "hand over", "claim"]) await step(act);
      if (look().claim?.state !== "active") await step("claim");
      if (look().claim?.state !== "active") for (const act of ["hand over", "claim"]) await step(act);
    }
    // In half of them its holder begins one more turn meanwhile, in a new log. Nothing is completed then before it is over.
    const task = s.view().task;
    const holder = s.view().claim!.session;
    let began = false;
    let left = logs.next() < 0.5 ? Math.floor(logs.next() * 6) : Number.POSITIVE_INFINITY;
    during = () => {
      if (left-- !== 0 || s.parts.workingState.task(task)!.status !== "open") return;
      began = true;
      s.goesOn(holder);
      s.log(holder, "start");
      did.push(`${holder.slice(5)} begins a turn in a new log while it is decided`);
      seen.newLogLate++;
    };
    let status = await s.finish(s.view().claim!.id);
    during = () => {};
    if (began) {
      assert.equal(status, "open", `seed ${seed}: ${did.join(", ")}`);
      s.log(holder, "end");
      await s.poll();
      await s.turns.reconcile();
      s.parts.workClaims.sweep();
      await s.settled();
      status = s.parts.workingState.task(task)!.status;
      assert.ok(!s.view().needsOwner.includes("late-change"), `seed ${seed}: ${did.join(", ")}`);
    }
    const said = `seed ${seed}, in ${[...at.values()].join(" and ")}: ${did.join(", ")}: ${JSON.stringify(found(s))}`;
    if (sensitive) assert.equal(status, "open", said);
    if (lone) assert.deepEqual([needs.length, needs.filter((path) => !JSON.stringify(found(s)).includes(path))], [visits ? 2 : 1, []], said);
    if (calm) assert.equal(status, "done", said);
    if (status === "done") ends.done++;
    else {
      // It is the owner's, or it waits for a turn whose end the records don't know: a clock set back put it before its start.
      const open = s.parts.db.prepare("SELECT session, started_at FROM turn_records WHERE ended IS NULL").all();
      assert.ok(s.view().needsOwner.length || (open.length && did.includes("clock")), `${said}: it waits, and the owner isn't asked`);
      for (const [reason, end] of [
        ["sensitive-change", "files"],
        ["unassessed", "unassessed"],
      ] as const)
        if (found(s).some((f) => f[0] === reason)) ends[end]++;
    }
    await s.stop();
  }
  const reached = { ...ends, ...seen };
  assert.ok(Object.values(reached).every(Boolean), `the sequences reach each of these: ${JSON.stringify(reached)}`);
});

// ---- another session at work beside a turn ----

/** What is found of a task's turns, each with the session it names and its files. */
const beside = (s: Awaited<ReturnType<typeof setup>>) => s.view().found.map((f) => [f.reason, f.why, f.session, f.files.map((x) => x.path)]);

/**
 * A turn of the worker, and one of the other session that began before it, did `other` and went on into it. `late`: the
 * other session's log isn't read before `read` is called.
 */
async function together(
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

for (const [name, how] of [
  ["it is still there", {}],
  ["it went to another folder before the worker's turn was over", { moves: true }],
  ["its turn ends there with no model call logged meanwhile, as one the owner stops", { quiet: true }],
  ["its turn began before the engine was restarted, and goes on", { quiet: true, restart: true, goesOn: true }],
  ["its log is read only after the worker's turn was measured, as one of a new session is", { late: true }],
] as Array<[string, { moves?: true; quiet?: true; restart?: true; goesOn?: true; late?: true }]>)
  test(`a task is unassessed when another session worked in the worker's folder during its turn, but for the files its own calls named: ${name}`, async (t) => {
    for (const tool of [undefined, "edit work.txt"]) {
      const root = folder(t, "ac-team-beside-");
      const s = await setup(root);
      const away = join(root, "elsewhere");
      mkdirSync(away);
      const work = () => {
        s.write("work.txt", "the worker's\n");
        s.write("others.txt", "the other session's\n");
      };
      const { claim, read } = await together(s, { ...how, moves: how.moves && away }, work, tool);
      await read();
      assert.equal(await s.finish(claim), "open", "the rule completed it with the other session's change taken for the worker's own");
      assert.deepEqual(beside(s), [["unassessed", "shared-folder", WORKER, tool ? ["others.txt"] : ["others.txt", "work.txt"]]]);
      await s.stop();
    }
  });

const LATE = { late: true } as const;
test("a sensitive change names no session when another was at work in the same checkout, in the worker's folder or in another, unless the turn's own calls named the file; ordinary work in another folder asks nothing", async (t) => {
  for (const place of [".", "web"])
    for (const how of [{}, { quiet: true, restart: true, goesOn: true } as const, LATE])
      for (const tool of how === LATE ? [undefined, "edit billing/ledger.ts"] : [undefined]) {
        const s = await setup(folder(t, "ac-team-beside-"), { files: { "billing/ledger.ts": "one\n", "web/page.ts": "one\n" }, where: { [OTHER]: place } });
        const { claim, read } = await together(s, how, () => s.write("billing/ledger.ts", "two\n"), tool);
        await read();
        assert.equal(await s.finish(claim), "open");
        const sensitive = beside(s).filter(([reason]) => reason === "sensitive-change");
        assert.deepEqual(sensitive, [["sensitive-change", "files", tool ? WORKER : null, ["billing/ledger.ts"]]], JSON.stringify([place, how, tool]));
        await s.stop();
      }
  const s = await setup(folder(t, "ac-team-beside-"), { files: { "web/page.ts": "one\n" }, where: { [OTHER]: "web" } });
  const { claim } = await together(s, { quiet: true, restart: true, goesOn: true }, () => s.write("work.txt", "the worker's\n"));
  assert.equal(await s.finish(claim), "done", JSON.stringify(beside(s)));
  await s.stop();
});

test("a change that named the worker names nobody any more once another session's log shows that it was at work there too", async (t) => {
  const s = await setup(folder(t, "ac-team-beside-"), { files: { "billing/ledger.ts": "one\n" } });
  const { claim, read } = await together(s, { late: true }, () => s.write("billing/ledger.ts", "two\n"));
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(beside(s), [["sensitive-change", "files", WORKER, ["billing/ledger.ts"]]]);
  const shown = s.view().mark;
  await read();
  s.parts.workClaims.sweep();
  await s.settled();
  assert.deepEqual(beside(s), [
    ["unassessed", "shared-folder", WORKER, ["billing/ledger.ts"]],
    ["sensitive-change", "files", null, ["billing/ledger.ts"]],
  ]);
  assert.notEqual(s.view().mark, shown, "what the owner was shown isn't what stands");
  await s.stop();
});

test("a session whose log is read only after the rule completed a task it worked beside is a late change, once, also over a restart and with Team off meanwhile", async (t) => {
  for (const off of [false, true]) {
    const s = await setup(folder(t, "ac-team-beside-"));
    const { claim, read } = await together(s, { late: true }, () => s.write("others.txt", "the other session's\n"));
    assert.equal(await s.finish(claim), "done");
    const pass = async () => {
      s.parts.workClaims.sweep();
      await s.settled();
    };
    const { project } = s.parts.db.prepare("SELECT project FROM team_runs").get() as { project: string };
    if (off) s.parts.workClaims.setSettings(project, { team: "off" });
    await read();
    await pass();
    if (off) {
      assert.deepEqual([s.view().listed, s.view().needsOwner, beside(s)], [null, [], []], "with Team off nothing is noted");
      s.parts.workClaims.setSettings(project, { team: "ask" });
      await pass();
    }
    const late = [["late-change", "shared-folder", WORKER, ["others.txt"]]];
    assert.deepEqual([s.view().status, s.view().listed?.reason, s.view().needsOwner, beside(s)], ["done", "late-change", ["late-change"], late]);
    s.parts.workClaims.clearMark(s.view().task, s.view().mark, "late-change");
    for (const again of ["at the next pass", "after a restart"]) {
      if (again === "after a restart") {
        await s.stop();
        s.start();
        await s.settled();
      }
      await pass();
      assert.deepEqual([s.view().listed, s.view().needsOwner, beside(s)], [null, [], []], `accepted once, ${again}`);
    }
    await s.stop();
  }
});

// docs/team.md, "Another session beside a turn": "What becomes known only after the rule completed the task is a late
// change", and "What was known then is no late change, also after a restart, or once the calls can't be read any more".
// The overlap was known when the rule completed the task, and the file was the worker's own because its calls named it.
for (const [name, more] of [
  ["went on for 2,100 entries since", 2100],
  ["has no log any more", 0],
] as const)
  test(`a task the rule completed stays as it is over a restart when nothing more is known of the session beside it, and the worker ${name}`, async (t) => {
    const s = await setup(folder(t, "ac-team-beside-"));
    const { claim } = await together(s, { quiet: true, restart: true }, () => s.write("work.txt", "the worker's\n"), "edit work.txt");
    assert.equal(await s.finish(claim), "done");
    for (let i = 0; i < more; i++) s.log(WORKER, undefined, { tool: `read note-${i}` });
    await s.poll();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([s.view().needsOwner, beside(s)], [[], []]);
    await s.stop();
    if (!more) rmSync(join(s.dataDir, "..", "logs", "worker.jsonl"));
    s.start();
    await s.settled();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([s.view().status, s.view().needsOwner, beside(s)], ["done", [], []]);
    await s.stop();
  });
