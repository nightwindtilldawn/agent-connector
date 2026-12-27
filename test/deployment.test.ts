// Deployments and restorations (src/deployment/) on a small application that is really installed, started and stopped
// (test/deployment-app.ts). What happens at every single point where one can be cut short is measured in
// experiments/development/rollback.ts. A few of those points are kept here.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { carryOut, recover, settleAsItIs } from "../src/deployment/carry.ts";
import { takeCheckpoint, verifyCheckpoint } from "../src/deployment/checkpoint.ts";
import * as gate from "../src/deployment/gate.ts";
import { DeploymentHistory } from "../src/deployment/history.ts";
import { type PlanBody, planDeployment, planRestoration } from "../src/deployment/plan.ts";
import { installed } from "./deployment-app.ts";

const body = (p: { body: unknown }) => p.body as PlanBody;

test("a deployment upgrades the ledger, records what it did, and going back brings the former data with a preview of the loss", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  a.named("First name");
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
  a.named("Second name");
  a.ledger((db) => db.exec("INSERT INTO work_tasks VALUES ('t', 'A task')"));
  writeFileSync(join(a.dataDir, "messaging-policy.json"), '{ "enabled": true }\n');
  writeFileSync(join(a.dataDir, "session-limits.json"), '{ "minutes": 60 }\n');

  const back = await planRestoration(a.history, a.ask, d.id, { settings: ["session-limits.json"] });
  assert.deepEqual([body(back).mode, body(back).blockers], ["code-and-data", []]);
  assert.ok(
    body(back).warnings.some((w) => /stay as they are: messaging-policy\.json/.test(w)),
    "a permission isn't put back unasked",
  );
  assert.deepEqual(
    body(back).lost.map((l) => [l.what, l.added, l.changed, l.removed]),
    [
      ["Messages between agents", 1, 0, 0],
      ["Tasks, claims and reviews", 1, 0, 0],
      ["Workstreams", 0, 1, 0],
    ],
  );
  const r = await carryOut(a.carry, back.id);
  assert.deepEqual([r.state, r.detail, a.at(), a.schema(), a.messages(), r.restores], ["done", null, a.versions.one, 1, ["before"], d.id]);
  assert.equal(a.named(), "First name");
  const setting = (name: string) => readFileSync(join(a.dataDir, name), "utf8");
  assert.deepEqual([/30/.test(setting("session-limits.json")), /true/.test(setting("messaging-policy.json"))], [true, true]);
  // Nothing was discarded: what was there is in the checkpoint made on the way.
  const kept = a.history.checkpoints().find((c) => c.id === r.checkpoint)!;
  assert.equal(await verifyCheckpoint(kept), null);
  assert.equal(kept.version.schema, 2);
  // And it can be had again: forward by a plan, back to that data by its checkpoint.
  const again = await planRestoration(a.history, a.ask, r.id, { data: true });
  assert.deepEqual([body(again).mode, body(again).checkpoint!.id], ["code-and-data", kept.id]);
  assert.equal((await carryOut(a.carry, again.id)).state, "done");
  assert.deepEqual([a.at(), a.schema(), a.named()], [a.versions.two, 2, "Second name"]);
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
  const asked: string[] = [];
  const approve = async (plan: { id: string }) => {
    asked.push(plan.id);
    return null;
  };
  await assert.rejects(carryOut({ ...a.carry, approve }, back.id), /was changed/);
  assert.deepEqual(asked, []);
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
  assert.deepEqual(
    [await verifyCheckpoint(c), Object.keys(manifest.files)],
    [null, ["agent-key", "claude-channel/app.json", "messaging-policy.json", "session-limits.json"]],
  );
});

test("what was used, taken back or sent since isn't so again after a restoration", async (t) => {
  const a = installed(t);
  await a.host.start();
  for (const m of ["delivered since", "still waiting", "purged since"]) a.write(m);
  a.ledger((db) => db.exec("INSERT INTO agent_pair_approvals VALUES ('a', 'kept'), ('a', 'revoked since')"));
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  a.ledger((db) => {
    db.exec(
      "UPDATE agent_messages SET state = 'observed', receipt = 'r' WHERE text = 'delivered since'; DELETE FROM agent_messages WHERE text = 'purged since'",
    );
    db.exec(
      "DROP TRIGGER approvals_kept; DELETE FROM agent_pair_approvals WHERE session_b = 'revoked since'; INSERT INTO agent_pair_approvals VALUES ('a', 'given since')",
    );
    db.exec("INSERT INTO operation_steps VALUES ('deployment', 'deployment.x', 'deployment', 'r1')");
  });
  const back = await planRestoration(a.history, a.ask, d.id);
  assert.deepEqual(body(back).stays, { "Messages between agents": 2, "Permissions of agents": 1, "Approvals of operations": 1 });
  assert.equal((await carryOut(a.carry, back.id)).state, "done");
  const all = <T>(sql: string) =>
    a.ledger(
      (db) =>
        db
          .prepare(sql)
          .all()
          .map((r) => Object.values(r).join(" ")) as T,
    );
  assert.deepEqual(all("SELECT text, state FROM agent_messages"), ["delivered since observed", "still waiting queued"]);
  assert.deepEqual(all("SELECT session_b FROM agent_pair_approvals"), ["kept"], "not what was revoked, and not what was given since");
  assert.deepEqual(all("SELECT use FROM operation_steps"), ["deployment.x"], "a used approval stays used");
  assert.throws(() => a.ledger((db) => db.exec("DELETE FROM agent_pair_approvals")), /Not like this/, "the ledger's own rules are back");
});

test("what is recorded after the approval is approved again, or the restoration is given up", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.named("First name");
  const d = await carryOut(a.carry, (await planDeployment(a.history, a.ask, a.versions.two)).id);
  a.named("Second name");
  const back = await planRestoration(a.history, a.ask, d.id);
  const asked: Array<string | null> = [];
  // The engine still runs while the owner decides, and somebody writes. No row is added: only a count wouldn't show it.
  const owner = (again: boolean): typeof a.carry => ({
    ...a.carry,
    approve: async (plan, since) => {
      asked.push(since);
      if (since === null) a.named(`Name ${asked.length}`);
      return since === null || again ? a.carry.approve(plan, since) : null;
    },
  });
  const given = await carryOut(owner(false), back.id);
  assert.deepEqual([given.state, a.at(), a.schema(), a.named()], ["undone", a.versions.two, 2, "Name 1"]);
  assert.match(given.detail!, /Changed after you approved: Workstreams\. Going on wasn't approved\./);
  assert.ok(await a.host.running());
  const r = await carryOut(owner(true), (await planRestoration(a.history, a.ask, d.id)).id);
  assert.deepEqual([r.state, a.named(), asked.map((s) => s !== null)], ["done", "First name", [false, true, false, true]]);
  assert.notEqual(r.plan, back.id, "on record is the plan that was carried out");
  // Usage and sessions are read again by themselves, so they are no reason to ask.
  const next = await planDeployment(a.history, a.ask, a.versions.two);
  assert.equal((await carryOut(a.carry, next.id)).state, "done");
});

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

type App = ReturnType<typeof installed>;
/** Carries a plan out in a program of its own that is killed at one point. */
async function cut(a: App, plan: string, point: string) {
  const child = fork(join(import.meta.dirname, "deployment-cut.ts"), [a.folder, a.dataDir, plan, point], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  await new Promise((done) => child.once("exit", done));
  assert.ok(a.history.running(), "it was cut short");
}

// Found by killing the command at random moments (experiments/development/rollback.ts): the engine it had started was
// still opening its ledger. The next command started a second one, which ended at once, and called that a failure.
test("an engine that a killed command had started, and that is still coming up, is waited for", async (t) => {
  const a = installed(t);
  await a.host.start();
  const plan = await planDeployment(a.history, a.ask, a.versions.two);
  writeFileSync(join(a.dataDir, "slow.txt"), "1500");
  await cut(a, plan.id, "start: the gate is open");
  const left = a.host.start();
  while (!gate.held(a.dataDir)) await wait(10);
  const settled = (await recover(a.carry))!;
  await left;
  assert.deepEqual([settled.state, settled.detail], ["done", null]);
  assert.equal((await a.host.running())?.pid, a.host.started.at(-2)!.pid, "the first of the two");
});

for (const [kind, point, expected] of [
  ["deployment", "stop: the engine has ended", "undone"],
  ["deployment", "code: begun", "undone"],
  ["deployment", "code: before it is recorded", "undone"],
  ["deployment", "start: begun", "done"],
  ["deployment", "start: the gate is open", "done"],
  ["restoration", "code: done", "undone"],
  ["restoration", "data: begun", "undone"],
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
    assert.ok(!existsSync(join(a.dataDir, "ledger.db.next")));
  });
