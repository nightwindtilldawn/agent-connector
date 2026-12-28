// What another program does at the very moment a deployment or a restoration acts (src/deployment/place.ts and carry.ts):
// while a file it wants is open, while it waits for that, and between its last look and the opening of the gate. The cases
// were reported by the seventh independent review. Here the other program is a real one that has the ledger open.
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { carryOut, recover, settleAsItIs } from "../src/deployment/carry.ts";
import { outcome } from "../src/deployment/run.ts";
import * as gate from "../src/deployment/gate.ts";
import { Installation } from "../src/deployment/installation.ts";
import { onSight, oneFile, put } from "../src/deployment/place.ts";
import { planDeployment, planRestoration } from "../src/deployment/plan.ts";
import { installed } from "./deployment-app.ts";
import { tempDir } from "./temp-dir.ts";

type App = ReturnType<typeof installed>;
const LIMITS = "session-limits.json";
const minutes = (a: App) => JSON.parse(readFileSync(join(a.dataDir, LIMITS), "utf8")).minutes as number;
/** A deployment that was made, what was recorded since, and the plan to take it back with its data and that setting. */
async function goingBack(t: Parameters<typeof installed>[0]) {
  const a = installed(t);
  await a.host.start();
  a.named("Old");
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  a.named("New");
  writeFileSync(join(a.dataDir, LIMITS), '{ "minutes": 60 }\n');
  const plan = await planRestoration(a.history, a.ask, d.id, { settings: [LIMITS] });
  const run = () => a.history.list(1)[0]!;
  return {
    a,
    plan,
    run,
    work: () => join(a.dataDir, "checkpoints", `${run().id}.work`),
    own: () => a.history.checkpoints().find((c) => c.id === run().checkpoint)!,
  };
}
/** Does something at one point of a run. */
const when = (a: App, point: string, act: () => void): App["carry"] => ({ ...a.carry, at: (here) => void (here === point && act()) });
const former = (a: App) => [a.at(), a.schema(), a.named(), minutes(a)];

test("a ledger that another program has open is waited for, and what it writes in that time is neither lost nor replaced", async (t) => {
  const { a, plan } = await goingBack(t);
  let wrote = false;
  const opens = () => {
    const theirs = new DatabaseSync(join(a.dataDir, "ledger.db"));
    theirs.prepare("SELECT count(*) FROM workstreams").get();
    setTimeout(() => {
      theirs.exec("UPDATE workstreams SET name = 'Written while it waited'");
      theirs.close();
      wrote = true;
    }, 350);
  };
  const r = await carryOut(when(a, "data: begun", opens), plan.id);
  assert.deepEqual([wrote, r.state, ...former(a)], [true, "undone", a.versions.two, 2, "Written while it waited", 60]);
  assert.match(r.detail!, /^ledger\.db was written by somebody else after the engine had ended/);
  assert.ok(await a.host.running());
});

test("where the way back is damaged while it waits for the ledger, nothing is started on the one it goes back to", async (t) => {
  const { a, plan, own } = await goingBack(t);
  const opens = () => {
    const theirs = new DatabaseSync(join(a.dataDir, "ledger.db"), { readOnly: true });
    theirs.prepare("SELECT count(*) FROM workstreams").get();
    setTimeout(() => {
      const db = new DatabaseSync(join(own().folder, "ledger.db"));
      db.exec("DELETE FROM workstreams");
      db.close();
      theirs.close();
    }, 350);
  };
  const began = a.host.started.length;
  const r = await carryOut(when(a, "data: begun", opens), plan.id);
  assert.deepEqual([r.state, ...former(a)], ["undone", a.versions.two, 2, "New", 60]);
  assert.match(r.detail!, /^What was put aside before it can't be gone back to/);
  assert.equal(a.host.started.length, began + 1, "only the version that was there");
});

test("a ledger that stays open is given up, and everything is as it was", async (t) => {
  const { a, plan } = await goingBack(t);
  let theirs: DatabaseSync | undefined;
  const opens = () => {
    theirs = new DatabaseSync(join(a.dataDir, "ledger.db"), { readOnly: true });
    theirs.prepare("SELECT count(*) FROM workstreams").get();
  };
  const r = await carryOut(when(a, "data: begun", opens), plan.id);
  theirs!.close();
  assert.deepEqual([r.state, ...former(a)], ["undone", a.versions.two, 2, "New", 60]);
  assert.match(r.detail!, /^Another program has it open/);
});

test("what was prepared is looked at as it gets its place, and a file of that name beside the ledger is nobody's business", async (t) => {
  const { a, plan, work } = await goingBack(t);
  const beside = join(a.dataDir, `${LIMITS}.next`);
  writeFileSync(beside, "mine\n");
  const r = await carryOut(
    when(a, "data: the ledger is replaced", () => writeFileSync(join(work(), "next", LIMITS), '{ "minutes": 17 }\n')),
    plan.id,
  );
  assert.deepEqual([r.state, ...former(a)], ["undone", a.versions.two, 2, "New", 60]);
  assert.match(r.detail!, /isn't what was put aside there\. Somebody else changed it/);
  assert.equal(readFileSync(beside, "utf8"), "mine\n");
  // In the very instant it gets its place: then it is taken away again, and kept.
  const other = await planRestoration(a.history, a.ask, a.history.list().at(-1)!.id, { settings: [LIMITS] });
  const instant = await carryOut(
    when(a, "data: a setting is moved", () => writeFileSync(join(work(), "next", LIMITS), '{ "minutes": 17 }\n')),
    other.id,
  );
  assert.deepEqual([instant.state, ...former(a)], ["undone", a.versions.two, 2, "New", 60]);
  const kept = join(work(), "out", LIMITS);
  assert.equal(instant.detail, `${LIMITS} was changed by somebody else as it got its place. The changed one is kept as ${kept}.`);
  assert.equal(readFileSync(kept, "utf8"), '{ "minutes": 17 }\n');
  // Nor is a folder used that somebody made where the run prepares its files.
  const next = await planRestoration(a.history, a.ask, a.history.list().at(-1)!.id, { settings: [LIMITS] });
  const strange = () => mkdirSync(join(work(), "next"), { recursive: true });
  const s = await carryOut(when(a, "stage: begun", strange), next.id);
  assert.deepEqual([s.state, ...former(a), readFileSync(beside, "utf8")], ["undone", a.versions.two, 2, "New", 60, "mine\n"]);
});

test("a setting that somebody takes away at the last moment stays away, and one they put in its place stays theirs", async (t) => {
  const { a, plan } = await goingBack(t);
  const at = join(a.dataDir, LIMITS);
  const gone = await carryOut(
    when(a, "data: the ledger is replaced", () => renameSync(at, `${at}.mine`)),
    plan.id,
  );
  assert.deepEqual([gone.state, existsSync(at), a.at(), a.schema(), a.named()], ["undone", false, a.versions.two, 2, "New"]);
  renameSync(`${at}.mine`, at);
  const again = await planRestoration(a.history, a.ask, a.history.list().at(-1)!.id, { settings: [LIMITS] });
  const late = await carryOut(
    when(a, "data: the ledger is replaced", () => writeFileSync(at, '{ "minutes": 10 }\n')),
    again.id,
  );
  assert.deepEqual([late.state, ...former(a)], ["undone", a.versions.two, 2, "New", 10]);
});

// This one and the next three were reported by the eighth review, each with a way to make it happen.
test("a file that was put back is the owner's, whatever is in it, when putting back is cut short and done again", async (t) => {
  const APPROVED = '{ "minutes": 30 }\n';
  // What there is at the stop, and what somebody makes there between the two times.
  for (const [then, since] of [
    [APPROVED, null],
    [null, null],
    [null, APPROVED],
  ] as const) {
    const { a, plan } = await goingBack(t);
    const limits = join(a.dataDir, LIMITS);
    const now = () => (existsSync(limits) ? readFileSync(limits, "utf8") : null);
    const stops = ["data: a setting is replaced", "back: a setting is put back"];
    const at = (point: string) => {
      if (point === "stop: the engine has ended") then === null ? renameSync(limits, join(a.dataDir, "before.txt")) : writeFileSync(limits, then);
      if (point === stops[0]) throw new Error(`Cut short at ${stops.shift()}.`);
    };
    await assert.rejects(carryOut({ ...a.carry, at }, plan.id), /Cut short at back: a setting is put back/);
    assert.deepEqual([stops, now()], [[], then]);
    if (since) writeFileSync(limits, since);
    const r = (await recover(a.carry))!;
    assert.deepEqual([r.state, a.at(), a.schema(), a.named(), now()], ["undone", a.versions.two, 2, "New", since ?? then], String([then, since]));
  }
});

// Reported by the ninth review. Windows keeps a file's name while another program has the file open.
test("no engine gets a file that has a second name, and a run waits for whoever keeps it", async (t) => {
  const names = (a: App) => ["ledger.db", LIMITS].map((name) => statSync(join(a.dataDir, name)).nlink);
  const reads = (file: string) => {
    const reader = new DatabaseSync(file, { readOnly: true });
    reader.prepare("SELECT count(*) FROM workstreams").get();
    return reader;
  };
  // For a moment only: it is waited for, on the way there and on the way back.
  for (const [point, folder, state] of [
    ["data: the ledger is moved", "next", "done"],
    ["back: the ledger is moved", "aside", "undone"],
  ] as const) {
    const { a, plan, work } = await goingBack(t);
    const found: Array<[string, number[]]> = [];
    const at = (here: string) => {
      if (here === point) {
        const reader = reads(join(work(), folder, "ledger.db"));
        setTimeout(() => reader.close(), 400);
      }
      // Already before the last look: there is nothing left then that anybody could hold on to.
      if (["start: begun", "back: done", "start: the gate is open", "back: the gate is open"].includes(here)) found.push([here, names(a)]);
      if (here === "data: done" && state === "undone") throw new Error("Made up.");
    };
    const r = await carryOut({ ...a.carry, at }, plan.id);
    const [before, opened] = state === "done" ? ["start: begun", "start: the gate is open"] : ["back: done", "back: the gate is open"];
    assert.deepEqual(
      [r.state, found],
      [
        state,
        [
          [before, [1, 1]],
          [opened, [1, 1]],
        ],
      ],
    );
    assert.ok(await a.host.running());
  }
});

test("where a second name can't be taken away, the version isn't started on it, and nor is the former one", async (t) => {
  const { a, plan, work } = await goingBack(t);
  const readers: DatabaseSync[] = [];
  const reads = (folder: string) => {
    const reader = new DatabaseSync(join(work(), folder, "ledger.db"), { readOnly: true });
    reader.prepare("SELECT count(*) FROM workstreams").get();
    readers.push(reader);
  };
  const nameless = () => statSync(join(a.dataDir, "ledger.db")).nlink;
  // Of the prepared ledger: it isn't put in place for good, so everything goes back.
  const r = await carryOut(
    when(a, "data: the ledger is moved", () => reads("next")),
    plan.id,
  );
  assert.deepEqual([r.state, ...former(a), nameless()], ["undone", a.versions.two, 2, "New", 60, 1]);
  assert.match(r.detail!, /Another program has it open/);
  // Of the owner's own one, as it is put back: nothing is started, and the next command goes on.
  const again = await planRestoration(a.history, a.ask, a.history.list().at(-1)!.id, { settings: [LIMITS] });
  const at = (point: string) => {
    if (point === "data: done") throw new Error("Made up.");
    if (point === "back: the ledger is moved") reads("aside");
  };
  await assert.rejects(carryOut({ ...a.carry, at }, again.id), /Another program has it open.*isn't finished/s);
  assert.match(gate.closed(a.dataDir)!, /isn't finished/);
  assert.equal(await a.host.running(), null);
  for (const reader of readers) reader.close();
  assert.equal((await recover(a.carry))!.state, "undone");
  assert.deepEqual([...former(a), nameless()], [a.versions.two, 2, "New", 60, 1]);
});

test("a name that somebody else gave a file stays, and nothing is started on that file, there or back or as it is", async (t) => {
  const { a, plan } = await goingBack(t);
  const [ledger, theirs] = [join(a.dataDir, "ledger.db"), join(a.dataDir, "fixture-copy.db")];
  const has = (file: string) => statSync(file).nlink;
  // The prepared one gets another name after everything was put in place: the version isn't started on it.
  const r = await carryOut(
    when(a, "start: begun", () => linkSync(ledger, theirs)),
    plan.id,
  );
  assert.deepEqual([r.state, ...former(a), has(ledger), existsSync(theirs)], ["undone", a.versions.two, 2, "New", 60, 1, true]);
  assert.match(r.detail!, /ledger\.db has 2 names\..*fsutil hardlink list/);
  renameSync(theirs, join(a.dataDir, "kept-by-them.db"));

  // The owner's own one gets another, as it is put back: nothing is started, by whatever command, until that name is gone.
  const next = async () => (await planRestoration(a.history, a.ask, a.history.list().at(-1)!.id, { settings: [LIMITS] })).id;
  for (const [name, settled] of [
    ["ledger.db", "undone"],
    [LIMITS, "undone"],
    ["ledger.db", "failed"],
  ] as const) {
    const file = join(a.dataDir, name);
    const at = (point: string) => {
      if (point === "data: done") throw new Error("Made up.");
      if (point === "back: done") linkSync(file, theirs);
    };
    const refused = (error: Error) => error.message.includes(`${file} has 2 names`);
    await assert.rejects(carryOut({ ...a.carry, at }, await next()), refused);
    await assert.rejects(recover(a.carry), refused);
    await assert.rejects(
      settleAsItIs(a.carry, async () => true),
      refused,
    );
    assert.deepEqual([has(file), existsSync(theirs), await a.host.running()], [2, true, null]);
    assert.match(gate.closed(a.dataDir)!, /isn't finished/);
    unlinkSync(theirs);
    const end = settled === "undone" ? await recover(a.carry) : await settleAsItIs(a.carry, async () => true);
    assert.deepEqual([end!.state, ...former(a), has(file), gate.closed(a.dataDir)], [settled, a.versions.two, 2, "New", 60, 1, null]);
  }

  // One that had another name before is found before anything stops: in the plan, and where it came after the plan.
  const planned = await next();
  await a.host.start();
  const { pid } = (await a.host.running())!;
  linkSync(ledger, theirs);
  await assert.rejects(carryOut(a.carry, planned), /ledger\.db has 2 names/);
  const again = await planRestoration(a.history, a.ask, a.history.list().at(-1)!.id, { settings: [LIMITS] });
  assert.match((again.body as { blockers: string[] }).blockers.join(), /ledger\.db has 2 names/);
  assert.deepEqual([(await a.host.running())!.pid, gate.closed(a.dataDir), existsSync(theirs)], [pid, null, true]);
});

test("what is left as it is has one name too, and the owner is told where the ledger isn't in its place", async (t) => {
  const { a, plan, work } = await goingBack(t);
  const ledger = join(a.dataDir, "ledger.db");
  const stops = when(a, "back: the ledger is put back", () => {
    // As if it had been cut short between the two: the ledger is back, and still has the name it was put aside by.
    linkSync(ledger, join(work(), "aside", "ledger.db"));
    throw new Error("Cut short.");
  });
  const at = (point: string) => {
    if (point === "data: done") throw new Error("Made up.");
    stops.at!(point);
  };
  await assert.rejects(carryOut({ ...stops, at }, plan.id), /Cut short/);
  assert.equal(statSync(ledger).nlink, 2);
  renameSync(ledger, join(a.dataDir, "theirs.db"));
  await assert.rejects(
    settleAsItIs(a.carry, async (found) => !/There is no ledger, so an empty one would be made\. The one from before is .*aside.*ledger\.db\.$/.test(found)),
    /didn't agree/,
  );
  renameSync(join(a.dataDir, "theirs.db"), ledger);
  assert.equal((await settleAsItIs(a.carry, async (found) => /The ledger has schema 2\.$/.test(found)))!.state, "failed");
  assert.deepEqual([gate.closed(a.dataDir), statSync(ledger).nlink, existsSync(join(work(), "aside", "ledger.db"))], [null, 1, false]);
});

test("what a killed engine left half written beside what stays is put right first, and isn't written into another file", async (t) => {
  const { a, plan } = await goingBack(t);
  const file = join(a.dataDir, "kept-records.db");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE kept (id INTEGER PRIMARY KEY, name TEXT NOT NULL, columns TEXT); INSERT INTO kept VALUES (1, 'team_runs', NULL); CREATE TABLE rows_1 (id TEXT);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) INSERT INTO rows_1 SELECT printf('run-%0100d', i) FROM n;
    PRAGMA cache_size = 1; BEGIN; UPDATE rows_1 SET id = 'half'; DELETE FROM rows_1 WHERE rowid > 20`);
  // As the files are at that moment, and so after a kill.
  const left = ["", "-journal"].map((end) => [end, readFileSync(file + end)] as const);
  db.exec("ROLLBACK");
  db.close();
  const rows = () => {
    const kept = new DatabaseSync(file, { readOnly: true });
    const found = kept.prepare("SELECT count(*) AS n, count(DISTINCT id) AS ids, max(id) AS last FROM rows_1").get()!;
    const sound = kept.prepare("PRAGMA integrity_check").get()!.integrity_check;
    kept.close();
    return [found.n, found.ids, found.last, sound];
  };
  const before = rows();
  assert.deepEqual(before, [3000, 3000, `run-${"3000".padStart(100, "0")}`, "ok"]);
  for (const [end, bytes] of left) writeFileSync(file + end, bytes);
  const r = await carryOut(a.carry, plan.id);
  assert.deepEqual([r.state, r.detail, existsSync(`${file}-journal`), rows()], ["done", null, false, before]);
});

test("a settings file in a folder goes back like any other, and what was there is put back like any other", async (t) => {
  const a = installed(t);
  await a.host.start();
  const [folder, name] = [join(a.dataDir, "claude-channel"), "claude-channel/app.json"];
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "app.json");
  writeFileSync(file, '{ "port": 1 }\n');
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  writeFileSync(file, '{ "port": 2 }\n');
  const plan = async () => (await planRestoration(a.history, a.ask, d.id, { data: true, settings: [name] })).id;
  const stops = when(a, "data: done", () => {
    throw new Error("Made up.");
  });
  const undone = await carryOut(stops, await plan());
  assert.deepEqual([undone.state, undone.detail, readFileSync(file, "utf8"), a.schema()], ["undone", "Made up.", '{ "port": 2 }\n', 2]);
  const done = await carryOut(a.carry, await plan());
  assert.deepEqual([done.state, readFileSync(file, "utf8"), a.schema()], ["done", '{ "port": 1 }\n', 1]);
});

test("the version that was there is started again only if it is there, and the gate stays closed until then", async (t) => {
  const { a, plan } = await goingBack(t);
  const began = a.host.started.length;
  const fails = (then: string, act: () => void): App["carry"] => ({
    ...a.carry,
    at: (point) => {
      if (point === "stage: done") throw new Error("Made up.");
      if (point === then) act();
    },
  });
  const moves = () => void a.repo.git(["switch", "-q", "--detach", a.versions.packages]);
  await assert.rejects(carryOut(fails("back: done", moves), plan.id), /The installation is at \w{8}, and this left it at \w{8}\. It isn't finished/);
  assert.deepEqual([a.host.started.length, a.at()], [began, a.versions.packages]);
  assert.match(gate.closed(a.dataDir)!, /isn't finished/);
  await assert.rejects(recover(a.carry), /nothing was changed/);
  a.repo.git(["switch", "-q", "--detach", a.versions.two]);
  assert.deepEqual([(await recover(a.carry))!.state, ...former(a)], ["undone", a.versions.two, 2, "New", 60]);
  // Once the gate is open it can only be said. It isn't called undone.
  const again = await planRestoration(a.history, a.ask, a.history.list().at(-1)!.id, { settings: [LIMITS] });
  const r = await carryOut(fails("back: the gate is open", moves), again.id);
  const wrong = r.checksAfter.filter((c) => !c.ok).map((c) => c.name);
  assert.deepEqual([r.state, r.detail, wrong, a.at()], ["undone", "Made up.", ["The version from before is installed"], a.versions.packages]);
  assert.match(outcome(r), /What was there was put back, and something is wrong now/);
});

test("a version from before that doesn't start again is on record as that", async (t) => {
  const { a, plan } = await goingBack(t);
  const host = Object.assign(Object.create(a.host) as typeof a.host, { start: () => Promise.reject(new Error("No such port.")) });
  const at = (point: string) => {
    if (point === "stage: done") throw new Error("Made up.");
  };
  const r = await carryOut({ ...a.carry, host, at }, plan.id);
  assert.deepEqual([r.state, r.checksAfter], ["undone", [{ name: "The version from before starts again", ok: false, detail: "No such port." }]]);
  // Nothing of it changed what is installed, so its next start isn't taken for somebody's deployment.
  assert.equal(a.history.last()!.to.commit, a.versions.two);
});

test("what changes while the packages are installed ends it before the engine is stopped", async (t) => {
  const a = installed(t);
  await a.host.start();
  const plan = await planDeployment(a.history, a.ask, a.versions.packages);
  const { pid } = (await a.host.running())!;
  const install = async (into: string) => {
    await a.carry.install(into);
    a.repo.git(["switch", "-q", "--detach", a.versions.plain]);
  };
  const d = await carryOut({ ...a.carry, install }, plan.id);
  assert.deepEqual([d.state, d.downFrom, a.at(), (await a.host.running())?.pid], ["undone", null, a.versions.plain, pid]);
  assert.match(d.detail!, /The installation isn't as it was when this was planned/);
});

test("the owner's word that everything stays as it was found is good only for what they were shown", async (t) => {
  const { a, plan } = await goingBack(t);
  await assert.rejects(
    carryOut(
      when(a, "code: done", () => {
        a.repo.git(["switch", "-q", "--detach", a.versions.packages]);
      }),
      plan.id,
    ),
    /isn't finished/,
  );
  const changes = async () => {
    a.repo.git(["switch", "-q", "--detach", a.versions.plain]);
    return true;
  };
  await assert.rejects(settleAsItIs(a.carry, changes), /isn't any more what the owner has agreed to/);
  assert.match(gate.closed(a.dataDir)!, /isn't finished/);
  // Also where the first thing that is wrong stays the same, and something else is written.
  a.repo.git(["switch", "-q", "--detach", a.versions.packages]);
  const said: string[] = [];
  for (const [what, act] of [
    ["a setting", () => writeFileSync(join(a.dataDir, LIMITS), '{ "minutes": 81 }\n')],
    ["the ledger", () => a.ledger((db) => db.exec("PRAGMA user_version = 77"))],
    ["a file of the version", () => writeFileSync(join(a.folder, "src", "db.ts"), "// somebody's\n")],
  ] as const) {
    const agreed = async (found: string) => {
      said.push(found);
      act();
      return true;
    };
    await assert.rejects(settleAsItIs(a.carry, agreed), /isn't any more what the owner has agreed to/, what);
    assert.match(gate.closed(a.dataDir)!, /isn't finished/, what);
  }
  assert.match(said[0]!, /this left it at \w{8}\.\nInstalled is \w{8}\. The ledger has schema 2\.$/);
  assert.match(said[2]!, /The ledger has schema 77\.$/);
  assert.equal((await settleAsItIs(a.carry, async () => true))!.state, "failed");
  assert.equal(gate.closed(a.dataDir), null);
});

test("what a killed command's Git left half written is moved, not written over", async (t) => {
  const a = installed(t);
  const next = a.repo.commit(
    { "docs/new.md": "All of it.\n".repeat(50), "src/db.ts": `${readFileSync(join(a.folder, "src", "db.ts"), "utf8")}// later\n` },
    "Later",
  );
  a.repo.git(["reset", "-q", "--hard", a.versions.one]);
  const installation = new Installation(a.folder);
  const [one, two] = [await installation.version(a.versions.one), await installation.version(next)];
  const half = a.repo.git(["show", `${next}:src/db.ts`]);
  writeFileSync(join(a.folder, "src", "db.ts"), half);
  await installation.move(one, { at: Date.now(), other: two.commit! });
  assert.deepEqual([a.at(), a.repo.git(["status", "--porcelain"])], [a.versions.one, ""]);
  const left = readdirSync(join(a.folder, ".git")).filter((f) => f.startsWith("left-by-a-deployment-"));
  assert.equal(readFileSync(join(a.folder, ".git", left[0]!, "src", "db.ts"), "utf8"), half);
});

test("whoever moves the installation or edits it touches one of the files that are watched while the gate is opened", async (t) => {
  const a = installed(t);
  const installation = new Installation(a.folder);
  for (const [what, act] of [
    ["another commit", () => a.repo.git(["switch", "-q", "--detach", a.versions.plain])],
    ["an edit", () => writeFileSync(join(a.folder, "src", "db.ts"), "// somebody's\n")],
    ["a file that is gone", () => renameSync(join(a.folder, "package.json"), join(a.folder, "theirs.json"))],
  ] as const) {
    let looks = 0;
    const look = async () => {
      if (++looks === 1) act();
      else throw new Error("Looked again.");
    };
    await assert.rejects(
      onSight(await installation.files(), look, () => assert.fail("It was done.")),
      /Looked again/,
      what,
    );
  }
});

test("something is done only on what was just looked at, and a file gets its place only where none is", async (t) => {
  const at = tempDir(t, "ac-place-");
  const [file, other] = [join(at, "a.txt"), join(at, "b.txt")];
  writeFileSync(file, "1");
  const seen: string[] = [];
  // Somebody writes it while it is looked at, twice, each time as much and at once. What is acted on is what was read last.
  await onSight(
    [file],
    async () => {
      seen.push(readFileSync(file, "utf8"));
      if (seen.length < 3) writeFileSync(file, String(seen.length + 1));
    },
    () => seen.push("acted"),
  );
  assert.deepEqual(seen, ["1", "2", "3", "acted"]);
  // One that has it open for a moment: it is looked at again after the wait, and what is wrong then stops it.
  let looks = 0;
  const busy = () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  };
  const look = async () => {
    if (++looks === 3) throw new Error("It was written meanwhile.");
  };
  await assert.rejects(onSight([file], look, busy), /written meanwhile/);
  assert.equal(looks, 3);
  put(file, other);
  assert.deepEqual([oneFile(file, other), oneFile(file, join(at, "none"))], [true, false]);
  writeFileSync(join(at, "c.txt"), "theirs");
  assert.throws(() => put(file, join(at, "c.txt")), /made by somebody else at that moment/);
  assert.equal(readFileSync(join(at, "c.txt"), "utf8"), "theirs");
});
