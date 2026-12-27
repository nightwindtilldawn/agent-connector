// Deployments and restorations (src/deployment/) on a small application that is really installed, started and stopped
// (test/deployment-app.ts). What happens at every single point where one can be cut short is measured in
// experiments/development/rollback.ts. A few of those points are kept here.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { carryOut, recover } from "../src/deployment/carry.ts";
import { takeCheckpoint, verifyCheckpoint } from "../src/deployment/checkpoint.ts";
import { DeploymentHistory } from "../src/deployment/history.ts";
import { type PlanBody, planDeployment, planRestoration } from "../src/deployment/plan.ts";
import { installed } from "./deployment-app.ts";

const body = (p: { body: unknown }) => p.body as PlanBody;

test("a deployment upgrades the ledger, records what it did, and going back brings the former data with a preview of the loss", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  const plan = await planDeployment(a.history, a.ask, a.versions.two);
  assert.deepEqual([body(plan).blockers, body(plan).schema, body(plan).pulls.map((p) => p.number)], [[], { now: 1, after: 2 }, [13]]);
  const d = await carryOut(a.carry, plan.id);
  assert.deepEqual([d.state, d.detail, a.at(), a.schema(), a.messages()], ["done", null, a.versions.two, 2, ["before"]]);
  assert.deepEqual(
    [d.by, d.authorization.kind, d.checksAfter.map((c) => c.ok), d.steps.at(-1)?.step],
    [{ kind: "session", session: "claude:deployer" }, "approved", [true, true, true, true], "verify"],
  );
  assert.ok(d.downFrom! < d.downTo! && d.startedAt <= d.downFrom! && d.downTo! <= d.endedAt!);
  a.write("after");
  a.ledger((db) => db.exec("INSERT INTO work_tasks VALUES ('t', 'A task'); UPDATE agent_messages SET text = 'changed' WHERE text = 'before'"));
  writeFileSync(join(a.dataDir, "messaging-policy.json"), '{ "enabled": true }\n');

  const back = await planRestoration(a.history, a.ask, d.id);
  assert.deepEqual([body(back).mode, body(back).blockers, body(back).settings], ["code-and-data", [], ["messaging-policy.json"]]);
  assert.deepEqual(
    body(back).lost.map((l) => [l.what, l.added, l.changed, l.removed]),
    [
      ["Messages between agents", 1, 1, 0],
      ["Tasks, claims and reviews", 1, 0, 0],
    ],
  );
  const r = await carryOut(a.carry, back.id);
  assert.deepEqual([r.state, r.detail, a.at(), a.schema(), a.messages(), r.restores], ["done", null, a.versions.one, 1, ["before"], d.id]);
  assert.match(readFileSync(join(a.dataDir, "messaging-policy.json"), "utf8"), /false/);
  // Nothing was discarded: what was there is in the checkpoint made on the way.
  const kept = a.history.checkpoints().find((c) => c.id === r.checkpoint)!;
  assert.equal(await verifyCheckpoint(kept), null);
  assert.equal(kept.version.schema, 2);
  // And it can be had again: forward by a plan, back to that data by its checkpoint.
  const again = await planRestoration(a.history, a.ask, r.id, true);
  assert.deepEqual([body(again).mode, body(again).checkpoint!.id], ["code-and-data", kept.id]);
  assert.equal((await carryOut(a.carry, again.id)).state, "done");
  assert.deepEqual([a.at(), a.schema(), a.messages()], [a.versions.two, 2, ["changed", "after"]]);
  assert.deepEqual(
    a.history.list().map((x) => [x.kind, x.state]),
    [
      ["restoration", "done"],
      ["restoration", "done"],
      ["deployment", "done"],
    ],
  );
});

test("where the former version can read the ledger, only the version goes back and nothing is lost", async (t) => {
  const a = installed(t);
  await a.host.start();
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.plain)).id);
  a.write("since");
  const back = await planRestoration(a.history, a.ask, d.id);
  assert.deepEqual([body(back).mode, body(back).lost, body(back).checkpoint], ["code", [], null]);
  assert.equal((await carryOut(a.carry, back.id)).state, "done");
  assert.deepEqual([a.at(), a.messages()], [a.versions.one, ["since"]]);
});

test("a version that doesn't start stays, says so, and is taken back only by an approval of its own", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.broken)).id);
  assert.equal(d.state, "failed");
  assert.match(d.detail!, /can't start/);
  assert.deepEqual([a.at(), a.schema()], [a.versions.broken, 2], "nothing went back by itself");
  const back = await planRestoration(a.history, a.ask, d.id);
  assert.deepEqual(body(back).lost, [], "nothing was recorded since");
  const refused = { ...a.carry, approve: async () => null };
  await assert.rejects(carryOut(refused, back.id), /didn't approve/);
  assert.equal(a.at(), a.versions.broken);
  assert.equal((await carryOut(a.carry, back.id)).state, "done");
  assert.deepEqual([a.at(), a.schema(), a.messages()], [a.versions.one, 1, ["before"]]);
});

test("packages are swapped with the version, and the former ones come back without being installed again", async (t) => {
  const a = installed(t);
  await a.host.start();
  const plan = await planDeployment(a.history, a.ask, a.versions.packages);
  assert.equal(body(plan).packages, true);
  const d = await carryOut(a.carry, plan.id);
  assert.deepEqual([d.state, a.packages()], ["done", "two"]);
  let installs = 0;
  const back = await planRestoration(a.history, a.ask, d.id);
  const r = await carryOut({ ...a.carry, install: async () => void installs++ }, back.id);
  assert.deepEqual([r.state, a.packages(), installs], ["done", "one", 0]);
});

test("what stands in the way is found before the owner is asked", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("x");
  const blocked = async (version: string) => body(await planDeployment(a.history, a.ask, version)).blockers;
  assert.match((await blocked(a.versions.unable))[0]!, /can't open a copy of the ledger: No such module/);
  assert.match((await blocked(a.versions.one))[0]!, /installed already/);
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  assert.match((await blocked(a.versions.plain))[0]!, /Going back to it is a restoration/);
  a.repo.write({ "src/db.ts": "changed\n" });
  assert.match((await blocked(a.versions.broken))[0]!, /changes that aren't committed/);
  a.repo.git(["checkout", "-q", "--", "."]);
  // A checkpoint that was touched since isn't used, however small the change.
  const { folder } = a.history.checkpoints().find((c) => c.id === d.checkpoint)!;
  appendFileSync(join(folder, "files", "claude-channel", "app.json"), " ");
  const back = await planRestoration(a.history, a.ask, d.id);
  assert.match(body(back).blockers[0]!, /app\.json was changed/);
  let asked = false;
  await assert.rejects(carryOut({ ...a.carry, approve: async () => ((asked = true), null) }, back.id), /was changed/);
  assert.equal(asked, false);
});

test("an approval is of one plan, once, and of what was so when it was planned", async (t) => {
  const a = installed(t);
  await a.host.start();
  const [one, two] = [await planDeployment(a.history, a.ask, a.versions.plain), await planDeployment(a.history, a.ask, a.versions.two)];
  const approval = { kind: "approved", request: "the-one", digest: one.digest, at: 1 } as const;
  await assert.rejects(carryOut({ ...a.carry, approve: async () => approval }, two.id), /approval is of another plan/);
  assert.equal((await carryOut({ ...a.carry, approve: async () => approval }, one.id)).state, "done");
  await assert.rejects(carryOut(a.carry, two.id), /isn't as it was when this was planned/);
  const next = await planDeployment(a.history, a.ask, a.versions.two);
  await assert.rejects(carryOut({ ...a.carry, approve: async () => ({ ...approval, digest: next.digest }) }, next.id), /used already/);
  assert.equal(a.at(), a.versions.plain);
  await a.host.stop();
});

test("a deployment nobody recorded is recorded without a name, and the owner can say whose it was", (t) => {
  const a = installed(t);
  let now = 1_000_000;
  const engine = () => {
    const h = new DeploymentHistory(a.dataDir, () => now);
    a.scope.after(() => h.close());
    return h;
  };
  const start = (commit: string, schema: number) => {
    const h = engine();
    const { run, outside } = h.started({
      pid: 1,
      folder: a.folder,
      version: { commit, tree: `t-${commit}`, branch: null, schema },
      changed: false,
      movedAt: now - 500,
    });
    return { h, run, outside };
  };
  const first = start("a", 1);
  assert.deepEqual([first.outside!.kind, first.outside!.from.commit, first.outside!.by], ["first", null, { kind: "unknown" }]);
  now += 60_000;
  first.h.seen(first.run);
  first.h.close();
  now += 10_000;
  assert.equal(start("a", 1).outside, null, "the same version again is no deployment");
  now += 5_000;
  const { h, outside } = start("b", 2);
  assert.deepEqual(
    [outside!.kind, outside!.from.commit, outside!.to.commit, outside!.by, outside!.authorization],
    ["outside", "a", "b", { kind: "unknown" }, { kind: "unknown" }],
  );
  assert.deepEqual([outside!.downFrom, outside!.downTo], [1_070_000, 1_075_000], "last seen, and seen again");
  h.state(outside!.id, { kind: "session", session: "codex:x" }, "I asked for it on the phone.");
  const stated = engine().of(outside!.id)!;
  assert.deepEqual([stated.by, stated.authorization.kind], [{ kind: "session", session: "codex:x" }, "stated"]);
  assert.throws(() => (h as unknown as { db: { exec(s: string): void } }).db.exec("DELETE FROM deployments"), /history is kept/);
  assert.throws(() => (h as unknown as { db: { exec(s: string): void } }).db.exec("UPDATE deployments SET by = '{}'"), /never changes/);
  h.close();
});

test("a checkpoint taken while the engine writes is one consistent state", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.ledger((db) => {
    const add = db.prepare("INSERT INTO agent_messages (text) VALUES (?)");
    db.exec("BEGIN");
    for (let i = 0; i < 20_000; i++) add.run(`m${i} ${"x".repeat(200)}`);
    db.exec("COMMIT");
  });
  let going = true;
  // Each pair is written together: a copy with an odd number would be of no moment that ever was.
  const writes = (async () => {
    for (let i = 0; going; i++) {
      a.ledger((db) => db.exec(`BEGIN; INSERT INTO agent_messages (text) VALUES ('p${i}'); INSERT INTO agent_messages (text) VALUES ('q${i}'); COMMIT`));
      await new Promise((r) => setTimeout(r, 1));
    }
    return a.messages().length;
  })();
  const version = { commit: a.versions.one, tree: null, branch: null, schema: 1 };
  const { manifest, ...c } = await takeCheckpoint({
    dataDir: a.dataDir,
    into: join(a.dataDir, "checkpoints"),
    version,
    runtime: { node: "v", electron: null, packages: null },
  });
  going = false;
  await writes;
  assert.equal(manifest.ledger.rows.agent_messages! % 2, 0);
  assert.deepEqual([await verifyCheckpoint(c), Object.keys(manifest.files)], [null, ["agent-key", "claude-channel/app.json", "messaging-policy.json"]]);
});

for (const [kind, point, expected] of [
  ["deployment", "code: begun", "undone"],
  ["deployment", "code: before it is recorded", "undone"],
  ["deployment", "start: begun", "done"],
  ["restoration", "code: done", "undone"],
  ["restoration", "data: the ledger is replaced", "done"],
] as const)
  test(`a ${kind} cut short at "${point}" is ${expected} by the next command`, async (t) => {
    const a = installed(t);
    await a.host.start();
    a.write("before");
    let plan = await planDeployment(a.history, a.ask, a.versions.two);
    if (kind === "restoration") {
      const d = await carryOut(a.carry, plan.id);
      a.write("since");
      plan = await planRestoration(a.history, a.ask, d.id);
    }
    const child = fork(join(import.meta.dirname, "deployment-cut.ts"), [a.folder, a.dataDir, plan.id, point], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    await new Promise((done) => child.once("exit", done));
    assert.ok(a.history.running(), "it was cut short");
    await assert.rejects(carryOut(a.carry, plan.id), /cut short/);
    const settled = (await recover(a.carry))!;
    const forward = kind === "deployment" ? [a.versions.two, 2, ["before"]] : [a.versions.one, 1, ["before"]];
    const back = kind === "deployment" ? [a.versions.one, 1, ["before"]] : [a.versions.two, 2, ["before", "since"]];
    assert.deepEqual([settled.state, a.at(), a.schema(), a.messages()], [expected, ...(expected === "done" ? forward : back)]);
    assert.ok(await a.host.running(), "and the application runs");
    assert.equal(await recover(a.carry), null);
    assert.ok(!existsSync(join(a.dataDir, "ledger.db.next")) && readdirSync(join(a.dataDir, "checkpoints")).length > 0);
  });
