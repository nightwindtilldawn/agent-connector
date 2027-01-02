// Part 4 of 7. This was one file, split by running time so that CI runs the parts side by side: 6 more are
// beside it (test/team-baselines.test.ts is the first), and what they share is in test/team-baselines-setup.ts.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PLAN_SCHEMA } from "../src/api-types.ts";
import { watchedFiles } from "../src/team-baselines.ts";
import { sensitiveConcern } from "../src/team-sensitive.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { TEAM_LEADER, REVIEWS, LEAD, WORKER, OTHER, REVIEWER, wait, folder, setup, quickStore, found, does, afterCommits } from "./team-baselines-setup.ts";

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

test("a turn whose two measurements are both lost is one finding, not one for each", async (t) => {
  const s = await setup(folder(t, "ac-team-cut-off-"));
  const claim = await s.claim();
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  s.write("notes.txt", "more\n");
  // As an engine from before checks were written down left it.
  s.parts.db.exec("UPDATE team_turn_checks SET goes_on = NULL");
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
