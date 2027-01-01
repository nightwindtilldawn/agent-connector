// A deployment or a restoration that is cut short (src/deployment/carry.ts), on the small application of
// test/deployment-app.ts: nothing starts before it is settled, the next command finishes it or puts back what was there,
// and what somebody else made of it in between is neither. Every single point is measured in
// experiments/development/rollback.ts.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { carryOut, recover, settleAsItIs } from "../src/deployment/carry.ts";
import * as gate from "../src/deployment/gate.ts";
import { type PlanBody, planDeployment, planRestoration } from "../src/deployment/plan.ts";
import { application, HOLD, installed } from "./deployment-app.ts";
import { tempDir } from "./temp-dir.ts";

const body = (p: { body: unknown }) => p.body as PlanBody;

type App = ReturnType<typeof installed>;
/** Carries a plan out in a program of its own that is killed at one point. One that doesn't get there is ended, and said. */
async function cut(a: Omit<App, "versions">, plan: string, point: string) {
  const child = fork(join(import.meta.dirname, "deployment-cut.ts"), [a.folder, a.dataDir, plan, point], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    timeout: 120_000,
  });
  await new Promise((done) => child.once("exit", done));
  assert.equal(child.killed, false, `it didn't come to "${point}" in time`);
  assert.ok(a.history.running(), "it was cut short");
}

test("while a deployment isn't finished, no version starts on the data folder, also with nothing running", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  const plan = await planDeployment(a.history, a.ask, a.versions.plain); // the same schema: its engine could open the ledger
  await cut(a, plan.id, "code: done");
  assert.match(gate.closed(a.dataDir)!, /isn't finished\. Settle it first:\nnode run\.ts recover/);
  assert.equal(a.at(), a.versions.plain);
  await assert.rejects(a.host.start(), /not a database/, "the version that is installed now");
  a.repo.git(["switch", "-q", "--detach", a.versions.one]);
  await assert.rejects(a.host.start(), /not a database/, "and the one before it");
  a.repo.git(["switch", "-q", "--detach", a.versions.plain]);
  assert.equal((await recover(a.carry))!.state, "undone");
  assert.deepEqual([gate.closed(a.dataDir), a.at(), a.messages()], [null, a.versions.one, ["before"]]);
  await a.host.stop();
  // A version from before the lock couldn't be kept out, so it is no version to go to.
  const old = a.repo.commit({ "src/main.ts": "// no lock\n" }, "An old one");
  a.repo.git(["reset", "-q", "--hard", a.versions.one]);
  assert.match(body(await planDeployment(a.history, a.ask, old)).blockers.join(" "), /doesn't take the data folder's lock/);
});

test("what somebody else changed in between is neither finished nor put back, until the owner has looked", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  await cut(a, (await planDeployment(a.history, a.ask, a.versions.two)).id, "code: done");
  // Somebody opens the folder by hand and starts the new version: the ledger is upgraded, and nothing on record says so.
  gate.open(a.dataDir);
  await a.host.start();
  a.write("since");
  const found = [a.at(), a.schema(), a.messages()];
  await assert.rejects(recover(a.carry), /opened to engines while this wasn't finished.*nothing was changed/);
  await a.host.stop();
  await gate.close(a.dataDir, `${a.history.running()!.id} isn't finished.`);
  await assert.rejects(recover(a.carry), /schema 2, and this left it at 1/);
  assert.deepEqual([a.at(), a.schema(), a.messages()], found);
  await assert.rejects(
    settleAsItIs(a.carry, async () => false),
    /didn't agree/,
  );
  const settled = (await settleAsItIs(a.carry, async (text) => /schema 2/.test(text)))!;
  assert.deepEqual([settled.state, gate.closed(a.dataDir), a.history.running()], ["failed", null, null]);
  assert.deepEqual([a.at(), a.schema(), a.messages()], found);
});

// This one and the next were reported by the second independent review, each with a way to make it happen.
test("no version is started on an installation somebody moved, whichever point the command was killed at", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  await cut(a, (await planDeployment(a.history, a.ask, a.versions.two)).id, "start: begun");
  a.repo.git(["switch", "-q", "--detach", a.versions.plain]);
  const began = a.host.started.length;
  await assert.rejects(recover(a.carry), /is at \w{8}, and this left it at \w{8}\..*nothing was changed/);
  assert.match(gate.closed(a.dataDir)!, /isn't finished/, "still closed");
  assert.deepEqual([a.host.started.length, a.schema(), a.at()], [began, 1, a.versions.plain]);
  // Once it is where the command left it, it can be told what to do: no version was started yet, so it is put back.
  a.repo.git(["switch", "-q", `production/${a.versions.two.slice(0, 8)}`]);
  assert.deepEqual([(await recover(a.carry))!.state, a.at(), a.schema(), a.messages()], ["undone", a.versions.one, 1, ["before"]]);
});

test("a file somebody edited is never taken back, and one that was being written is", async (t) => {
  const a = installed(t);
  await a.host.start();
  const file = (name: string) => join(a.folder, ...name.split("/"));
  await cut(a, (await planDeployment(a.history, a.ask, a.versions.plain)).id, "code: done");
  const main = readFileSync(file("src/main.ts"), "utf8");
  writeFileSync(file("src/main.ts"), `${main}// the owner's own\n`);
  await assert.rejects(recover(a.carry), /changed by somebody else: src\/main\.ts\. .*nothing was changed/);
  assert.match(readFileSync(file("src/main.ts"), "utf8"), /the owner's own/);
  writeFileSync(file("src/main.ts"), main);
  assert.equal((await recover(a.carry))!.state, "undone");

  // The command ends while Git moves the files: one is new, one is replaced, one is half there, and Git's list is the old one.
  const next = a.repo.commit(
    { "src/migrations.ts": `${readFileSync(file("src/migrations.ts"), "utf8")}// two\n`, "docs/new.md": "All of it.\n".repeat(50), "docs/more.md": "x\n" },
    "Later",
  );
  a.repo.git(["reset", "-q", "--hard", a.versions.one]);
  const again = await planDeployment(a.history, a.ask, next);
  await cut(a, again.id, "code: begun");
  const of = (name: string) => a.repo.git(["show", `${next}:${name}`]);
  writeFileSync(file("src/migrations.ts"), `${of("src/migrations.ts")}\n`);
  mkdirSync(file("docs"));
  writeFileSync(file("docs/new.md"), of("docs/new.md").slice(0, 40));
  const undone = (await recover(a.carry))!;
  assert.deepEqual([undone.state, a.at(), a.repo.git(["status", "--porcelain"])], ["undone", a.versions.one, ""]);
  // Its own beginnings aren't in the way of the next attempt, and an edit in the same place would have been kept.
  await cut(a, (await planDeployment(a.history, a.ask, next)).id, "code: begun");
  writeFileSync(file("src/migrations.ts"), "// somebody's\n");
  await assert.rejects(recover(a.carry), /changed by somebody else: src\/migrations\.ts/);
  a.repo.git(["checkout", "-q", "--", "src/migrations.ts"]);
  await recover(a.carry);
  assert.equal((await carryOut(a.carry, (await planDeployment(a.history, a.ask, next)).id)).state, "done");
});

// Found by the random kills too: the next command came while the lock of the Git that had moved the files was new.
test("a Git that a killed command had started is waited for, and the lock of one that was ended is put aside", async (t) => {
  const a = installed(t);
  await a.host.start();
  // A checkout of its own, and one that is a worktree of another: its lock is elsewhere.
  a.repo.git(["worktree", "add", "-q", "--detach", join(tempDir(a.scope, "ac-linked-"), "app"), a.versions.one]);
  const linked = a.repo.git(["worktree", "list", "--porcelain"]).match(/^worktree (.*ac-linked-.*)$/m)![1]!;
  const b = application(a.scope, a.repo, linked);
  await b.host.start();
  for (const app of [a, b]) {
    const lock = resolve(app.folder, a.repo.git(["rev-parse", "--git-path", "index.lock"], app.folder));
    const left = () => readdirSync(dirname(lock)).filter((f) => f.startsWith("index.lock")).length;
    for (const ends of [true, false]) {
      await cut(app, (await planDeployment(app.history, app.ask, a.versions.two)).id, "code: begun");
      writeFileSync(lock, "");
      if (ends) setTimeout(() => rmSync(lock), 500);
      assert.deepEqual([(await recover(app.carry))!.state, app.at(), left()], ["undone", a.versions.one, ends ? 0 : 1]);
    }
  }
});

// Reported by the third independent review. Where it hadn't come to the file yet, theirs simply stays.
for (const [point, file, came] of [
  ["data: the ledger is replaced", "session-limits.json", "undone"],
  ["data: done", "session-limits.json", "refused"],
  ["data: done", "ledger.db", "refused"],
  ["start: begun", "session-limits.json", "refused"],
] as const)
  test(`a restoration cut short at "${point}" is ${came} where somebody else wrote ${file}, and theirs is kept`, async (t) => {
    const a = installed(t);
    await a.host.start();
    a.write("before");
    const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
    writeFileSync(join(a.dataDir, "session-limits.json"), '{ "minutes": 60 }\n');
    await cut(a, (await planRestoration(a.history, a.ask, d.id, { settings: ["session-limits.json"] })).id, point);
    const at = join(a.dataDir, file);
    if (file === "ledger.db") a.write("by hand");
    else writeFileSync(at, '{ "minutes": 10 }\n');
    const [theirs, began] = [readFileSync(at), a.host.started.length];
    if (came === "undone") {
      assert.deepEqual([(await recover(a.carry))!.state, a.at(), a.schema(), a.messages()], [came, a.versions.two, 2, ["before"]]);
      return assert.ok(readFileSync(at).equals(theirs));
    }
    await assert.rejects(recover(a.carry), (e: Error) => e.message.includes(`${file} was written by somebody else`) && /nothing was changed/.test(e.message));
    assert.deepEqual([readFileSync(at).equals(theirs), a.host.started.length], [true, began]);
    assert.match(gate.closed(a.dataDir)!, /isn't finished/);
    // Once they have taken it out of the way, everything is as it was before the restoration.
    renameSync(at, join(a.dataDir, "mine.txt"));
    assert.equal((await recover(a.carry))!.state, "undone");
    const minutes = JSON.parse(readFileSync(join(a.dataDir, "session-limits.json"), "utf8")).minutes;
    assert.deepEqual([a.at(), a.schema(), a.messages(), minutes], [a.versions.two, 2, ["before"], 60]);
    assert.ok(readFileSync(join(a.dataDir, "mine.txt")).equals(theirs));
  });

// Reported by the fourth independent review: the gate keeps engines out, and other programs can still write. What they
// write after the stop is neither in the checkpoint nor in what was tried.
/** The owner, who is asked again because something came before the stop, and somebody who writes while they decide. */
const slowly = (a: App, first: () => void, second: () => void) => {
  const asked: Array<string | null> = [];
  const carry: typeof a.carry = {
    ...a.carry,
    approve: async (plan, since) => {
      asked.push(since);
      (since === null ? first : second)();
      return a.carry.approve(plan, since);
    },
  };
  return { asked, carry };
};
/** A version at schema `n` whose start writes every message small. */
const small = (a: App, n: 1 | 2) => {
  a.repo.git(["switch", "-q", "--detach", n === 1 ? a.versions.one : a.versions.two]);
  const text = a.repo.git(["show", `HEAD:src/db.ts`]).replace("return db;", 'db.exec("UPDATE agent_messages SET text = lower(text)"); return db;');
  const commit = a.repo.commit({ "src/db.ts": `${text}\n` }, "Writes them small");
  a.repo.git(["switch", "-q", "main"]);
  return commit;
};

for (const file of ["ledger.db", "session-limits.json", "kept-records.db"] as const)
  test(`a restoration doesn't go over a ${file} that somebody writes while the owner is asked again`, async (t) => {
    const a = installed(t);
    await a.host.start();
    a.write("before");
    a.named("First name");
    const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
    const [limits, at] = [join(a.dataDir, "session-limits.json"), join(a.dataDir, file)];
    writeFileSync(limits, '{ "minutes": 20 }\n');
    const plan = await planRestoration(a.history, a.ask, d.id, { settings: ["session-limits.json"] });
    let theirs = Buffer.alloc(0);
    const { asked, carry } = slowly(
      a,
      () => a.named("Before the stop"),
      () => {
        if (file === "ledger.db") a.write("after the stop");
        else writeFileSync(at, '{ "minutes": 10 }\n');
        theirs = readFileSync(at);
      },
    );
    const r = await carryOut(carry, plan.id);
    assert.deepEqual([r.state, asked.length], ["undone", 2]);
    assert.ok(r.detail!.startsWith(`${file} was written by somebody else after the engine had ended`), r.detail!);
    assert.deepEqual([a.at(), a.schema(), a.named()], [a.versions.two, 2, "Before the stop"]);
    if (file === "ledger.db") assert.deepEqual(a.messages(), ["before", "after the stop"]);
    else assert.ok(readFileSync(at).equals(theirs));
    assert.ok(await a.host.running(), "and the version that was there runs again");
  });

// Reported by the fifth independent review: what a run reads of a checkpoint, and what it prepared, can be written too.
// The setting was read from the checkpoint before the owner is asked again, so there it is done, with the approved one.
for (const [what, path] of [
  ["the ledger that was prepared", (a: App) => join(a.dataDir, "checkpoints", `${a.history.running()!.id}.work`, "next", "ledger.db")],
  ["a settings file of the checkpoint it goes back to", (_: App, back: string) => join(back, "files", "session-limits.json")],
] as const)
  test(`a restoration doesn't put ${what} in place once somebody changed it`, async (t) => {
    const a = installed(t);
    await a.host.start();
    a.write("before");
    a.write("before too");
    a.named("First name");
    const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
    const [limits, back] = [join(a.dataDir, "session-limits.json"), a.history.checkpoints().find((x) => x.id === a.history.of(d.id)!.checkpoint)!];
    writeFileSync(limits, '{ "minutes": 20 }\n');
    const plan = await planRestoration(a.history, a.ask, d.id, { settings: ["session-limits.json"] });
    const { asked, carry } = slowly(
      a,
      () => a.named("Before the stop"),
      () => {
        const at = path(a, back.folder);
        if (at.endsWith(".json")) return writeFileSync(at, '{ "minutes": 10 }\n');
        const db = new DatabaseSync(at);
        db.exec("DELETE FROM agent_messages WHERE id = 2");
        db.close();
      },
    );
    const r = await carryOut(carry, plan.id);
    assert.equal(asked.length, 2);
    if (what.startsWith("a settings file")) {
      assert.deepEqual([r.state, a.at(), readFileSync(limits, "utf8")], ["done", a.versions.one, '{ "minutes": 30 }\n']);
      return;
    }
    assert.equal(r.state, "undone");
    assert.match(r.detail!, /isn't what was put aside there\. Somebody else changed it/);
    assert.deepEqual(
      [a.at(), a.messages(), a.named(), readFileSync(limits, "utf8")],
      [a.versions.two, ["before", "before too"], "Before the stop", '{ "minutes": 20 }\n'],
    );
  });

test("a checkpoint that somebody changed isn't what a version is tried on", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("a");
  const plan = await planDeployment(a.history, a.ask, small(a, 1));
  const { asked, carry } = slowly(
    a,
    () => a.write("B"),
    () => {},
  );
  const at = (point: string) => {
    if (point !== "checkpoint: done") return;
    const db = new DatabaseSync(join(a.history.checkpoints().find((x) => x.id === a.history.running()!.checkpoint)!.folder, "ledger.db"));
    db.exec("UPDATE agent_messages SET text = lower(text)");
    db.close();
  };
  const d = await carryOut({ ...carry, at }, plan.id);
  assert.deepEqual([d.state, asked, a.at(), a.messages()], ["undone", [null], a.versions.one, ["a", "B"]]);
  assert.match(d.detail!, /ledger\.db isn't what was put aside there/);
});

// Reported by the sixth independent review: what a run puts aside is the way back, and has to be one when it replaces something.
/** The checkpoint of the run that is under way, or was last. */
const own = (a: App) => a.history.checkpoints().find((x) => x.id === a.history.list(1)[0]!.checkpoint)!;
/** Somebody takes something out of that checkpoint's ledger. */
function damage(a: App, sql: string) {
  const db = new DatabaseSync(join(own(a).folder, "ledger.db"));
  db.exec(sql);
  db.close();
}

test("nothing is started on a ledger, or replaced, once what was put aside can't be gone back to", async (t) => {
  // The version rewrites what the ledger has, and only the checkpoint has it as it was.
  const a = installed(t);
  await a.host.start();
  a.write("a");
  const plan = await planDeployment(a.history, a.ask, small(a, 1));
  const first = slowly(
    a,
    () => a.write("B"),
    () => damage(a, "DELETE FROM agent_messages WHERE text = 'B'"),
  );
  const d = await carryOut(first.carry, plan.id);
  assert.deepEqual([d.state, first.asked.length, a.at(), a.messages()], ["undone", 2, a.versions.one, ["a", "B"]]);
  assert.match(d.detail!, /^What was put aside before it can't be gone back to: Its ledger isn't the one that was copied/);
  assert.match(own(a).problem!, /isn't the one that was copied/, "and the page says that it can't be used");
  // A restoration replaces the ledger itself.
  const next = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  a.named("First name");
  const back = await planRestoration(a.history, a.ask, next.id);
  const second = slowly(
    a,
    () => a.named("Before the stop"),
    () => damage(a, "DELETE FROM workstreams"),
  );
  const r = await carryOut(second.carry, back.id);
  assert.deepEqual([r.state, second.asked.length, a.at(), a.schema(), a.named()], ["undone", 2, a.versions.two, 2, "Before the stop"]);
  assert.ok(await a.host.running());
});

test("where what was put aside is damaged only after that, the run says that there is no way back", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  const plan = await planDeployment(a.history, a.ask, a.versions.two);
  const d = await carryOut({ ...a.carry, at: (point) => point === "start: the gate is open" && damage(a, "DELETE FROM agent_messages") }, plan.id);
  assert.deepEqual([d.state, a.at(), a.schema(), a.messages()], ["failed", a.versions.two, 2, ["before"]]);
  assert.match(d.detail!, /^The checkpoint from before can be used: What was put aside before it can't be gone back to/);
  assert.deepEqual(
    d.checksAfter.filter((c) => !c.ok).map((c) => c.name),
    ["The checkpoint from before can be used"],
  );
  assert.ok(own(a).problem);
});

test("a restoration that was cut short is put back from what it had moved, whatever became of the checkpoints", async (t) => {
  const a = installed(t);
  await a.host.start();
  const limits = join(a.dataDir, "session-limits.json");
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  writeFileSync(limits, '{ "minutes": 20 }\n');
  a.write("since");
  const ledger = readFileSync(join(own(a).folder, "ledger.db"));
  await cut(a, (await planRestoration(a.history, a.ask, d.id, { settings: ["session-limits.json"] })).id, "data: done");
  assert.deepEqual([a.schema(), readFileSync(limits, "utf8")], [1, '{ "minutes": 30 }\n'], "all of it was replaced");
  assert.ok(!readFileSync(join(own(a).folder, "ledger.db")).equals(ledger), "that is the restoration's own checkpoint");
  damage(a, "DELETE FROM agent_messages");
  const r = (await recover(a.carry))!;
  assert.deepEqual([r.state, a.at(), a.schema(), a.messages(), readFileSync(limits, "utf8")], ["undone", a.versions.two, 2, ["since"], '{ "minutes": 20 }\n']);
  const work = join(a.dataDir, "checkpoints", `${r.id}.work`);
  assert.deepEqual([readdirSync(join(work, "aside")), readdirSync(join(work, "out")), existsSync(join(work, "next"))], [[], [], false], "nothing is left over");
});

test("a version is started only on the ledger it was tried on, also where somebody writes while the owner is asked again", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("A");
  const plan = await planDeployment(a.history, a.ask, small(a, 2));
  const { asked, carry } = slowly(
    a,
    () => a.write("B"),
    () => a.write("C"),
  );
  const d = await carryOut(carry, plan.id);
  assert.deepEqual([d.state, asked.length, a.at(), a.schema(), a.messages()], ["undone", 2, a.versions.one, 1, ["A", "B", "C"]]);
  assert.match(d.detail!, /^ledger\.db was written by somebody else after the engine had ended/);
});

test("an installation that somebody moves while the owner is asked again is left where they put it", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("A");
  const target = small(a, 2);
  const plan = await planDeployment(a.history, a.ask, target);
  const { carry } = slowly(
    a,
    () => a.write("B"),
    () => a.repo.git(["switch", "-q", "--detach", a.versions.plain]),
  );
  await assert.rejects(carryOut(carry, plan.id), /The installation is at \w{8}, and this left it at \w{8}\. It isn't finished/);
  assert.deepEqual([a.at(), a.messages(), await a.host.running()], [a.versions.plain, ["A", "B"], null]);
  await assert.rejects(recover(a.carry), /nothing was changed/);
  a.repo.git(["switch", "-q", "main"]);
  assert.deepEqual([(await recover(a.carry))!.state, a.at(), a.messages()], ["undone", a.versions.one, ["A", "B"]]);
});

test("a version that upgrades nothing is tried again after the stop too", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("a");
  const commit = small(a, 1);
  const plan = await planDeployment(a.history, a.ask, commit);
  assert.deepEqual([body(plan).upgrade, body(plan).scope], [[], {}]);
  const { asked, carry } = slowly(
    a,
    () => a.write("B"),
    () => {},
  );
  assert.equal((await carryOut({ ...carry, approve: async (p, since) => (since ? null : carry.approve(p, since)) }, plan.id)).state, "undone");
  assert.deepEqual([a.at(), a.messages()], [a.versions.one, ["a", "B"]]);
  // With a yes to exactly that, it is done.
  const again = await planDeployment(a.history, a.ask, commit);
  assert.deepEqual(
    body(again).upgrade.map((u) => [u.what, u.changed]),
    [["Messages between agents", 1]],
  );
  assert.deepEqual([(await carryOut(a.carry, again.id)).state, a.messages(), asked], ["done", ["a", "b"], [null]]);
});

test("a deployment cut short before the gate was opened isn't started on a ledger that somebody wrote since", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  await cut(a, (await planDeployment(a.history, a.ask, a.versions.two)).id, "start: begun");
  a.write("by hand");
  assert.deepEqual([(await recover(a.carry))!.state, a.at(), a.schema(), a.messages()], ["undone", a.versions.one, 1, ["before", "by hand"]]);
  // And one that isn't cut short sees it too, up to the moment it opens the gate.
  const late = { ...a.carry, at: (point: string) => void (point === "start: begun" && a.write("at the last moment")) };
  const d = await carryOut(late, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  assert.deepEqual([d.state, a.at(), a.messages()], ["undone", a.versions.one, ["before", "by hand", "at the last moment"]]);
  assert.match(d.detail!, /^ledger\.db was written by somebody else/);
});

// Found by killing the command at random moments (experiments/development/rollback.ts): the engine it had started was
// still opening its ledger. The next command started a second one, which ended at once, and called that a failure.
test("an engine that a killed command had started, and that is still coming up, is waited for", async (t) => {
  const a = installed(t);
  await a.host.start();
  const plan = await planDeployment(a.history, a.ask, a.versions.two);
  writeFileSync(join(a.dataDir, HOLD), "");
  await cut(a, plan.id, "start: the gate is open");
  const left = a.host.start();
  // By its own word, and not longer than `left` waits for it: that one says why the engine ended, or that it took too long.
  await Promise.race([left, once(a.host.events, "holding")]);
  assert.ok(gate.held(a.dataDir), "it has the folder");
  assert.equal(await a.host.running(), null, "and answers nobody yet");
  // It comes up only when the second one has ended and is waited past, or when that failed: then what is settled says why.
  const comesUp = () => rmSync(join(a.dataDir, HOLD), { force: true });
  a.host.events.once("waiting", comesUp);
  const settled = (await recover(a.carry).finally(comesUp))!;
  await left;
  assert.deepEqual([settled.state, settled.detail], ["done", null]);
  assert.equal((await a.host.running())?.pid, a.host.started.at(-2)!.pid, "the first of the two");
});

for (const [kind, point, expected] of [
  ["deployment", "stop: the engine has ended", "undone"],
  // Its ledger still has beside it what the engine left there, and reading it touches that.
  ["deployment", "stop: done", "undone"],
  ["deployment", "code: begun", "undone"],
  ["deployment", "code: before it is recorded", "undone"],
  ["deployment", "start: begun", "undone"],
  ["deployment", "start: the gate is open", "done"],
  ["restoration", "code: done", "undone"],
  ["restoration", "data: begun", "undone"],
  ["restoration", "data: the ledger is replaced", "undone"],
  ["restoration", "data: a setting is replaced", "undone"],
  ["restoration", "start: begun", "undone"],
  ["restoration", "start: the gate is open", "done"],
] as const)
  test(`a ${kind} cut short at "${point}" is ${expected} by the next command`, async (t) => {
    const a = installed(t);
    await a.host.start();
    a.write("before");
    let plan = await planDeployment(a.history, a.ask, a.versions.two);
    if (kind === "restoration") {
      const d = await carryOut(a.carry, plan.id);
      a.write("since");
      writeFileSync(join(a.dataDir, "session-limits.json"), '{ "minutes": 60 }\n');
      plan = await planRestoration(a.history, a.ask, d.id, { settings: ["session-limits.json"] });
    }
    await cut(a, plan.id, point);
    await assert.rejects(carryOut(a.carry, plan.id), /cut short/);
    const settled = (await recover(a.carry))!;
    const forward = kind === "deployment" ? [a.versions.two, 2, ["before"], 30] : [a.versions.one, 1, ["before"], 30];
    const back = kind === "deployment" ? [a.versions.one, 1, ["before"], 30] : [a.versions.two, 2, ["before", "since"], 60];
    const minutes = JSON.parse(readFileSync(join(a.dataDir, "session-limits.json"), "utf8")).minutes;
    assert.deepEqual([settled.state, a.at(), a.schema(), a.messages(), minutes], [expected, ...(expected === "done" ? forward : back)]);
    assert.ok(await a.host.running(), "and the application runs");
    assert.deepEqual([await recover(a.carry), gate.closed(a.dataDir)], [null, null]);
    const work = join(a.dataDir, "checkpoints", `${settled.id}.work`);
    for (const made of ["version", "next"]) assert.ok(!existsSync(join(work, made)), `${made} was only prepared`);
  });
