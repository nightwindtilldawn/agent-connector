import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkTemporarySpace, retryTemporaryCleanup, scratch } from "../src/temporary.ts";
import { engineEnvironment } from "./fixtures/engine-environment.ts";
import { rehearsalHost } from "./deployment-app.ts";
import { tempDir } from "./temp-dir.ts";

test("the rollback rehearsal cannot inherit Grok startup or the caller's home or temporary folder", async (t) => {
  const root = tempDir(t, "ac-isolated-");
  const data = join(root, "data"),
    home = join(root, "home");
  mkdirSync(data);
  mkdirSync(join(root, "src"));
  const keys = ["AGENT_CONNECTOR_GROK_ACP_EXE", "AGENT_CONNECTOR_GROK_ACP_WORKSPACE"];
  for (const key of keys) {
    const value = process.env[key];
    process.env[key] = "synthetic";
    t.after(() => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
  // Record only the sentinel's presence. This fake engine deliberately exits before serving.
  writeFileSync(
    join(root, "src", "main.ts"),
    `
    import {writeFileSync} from "node:fs";
    import {execFileSync} from "node:child_process";
    const e=process.env;
    writeFileSync("observed.json",JSON.stringify([e.AGENT_CONNECTOR_DATA,e.HOME,e.TEMP,e.TMP,${JSON.stringify(keys)}.some(k=>k in e)]));
    writeFileSync("version.txt",execFileSync("git",["--version"],{windowsHide:true}));
  `,
  );
  const host = rehearsalHost(data, root, home);
  await assert.rejects(host.start("engine"), /ended before it answered/);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "observed.json"), "utf8")), [data, home, home, home, false]);
  assert.match(readFileSync(join(root, "version.txt"), "utf8"), /^git version /);
});

function isolated(t: TestContext) {
  const root = tempDir(t, "ac-cleanup-test-");
  const data = join(root, "data");
  mkdirSync(data);
  const env = engineEnvironment(join(root, "homes"));
  for (const key of ["TEMP", "TMP", "TMPDIR"] as const) {
    const was = process.env[key];
    process.env[key] = env[key];
    t.after(() => {
      if (was === undefined) delete process.env[key];
      else process.env[key] = was;
    });
  }
  const queue = join(data, "temporary-cleanup");
  const crash = (script: string) => {
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { scratch } from "./src/temporary.ts";
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      const data = process.argv[1];
      ${script}
      process.exit(73);
    `,
        data,
      ],
      { env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(child.status, 73, child.stderr);
    return child.pid;
  };
  return { data, queue, env, crash };
}

test("an interrupted copy is recovered, a live one, a child and an uncertain Grok stop stay put", async (t) => {
  const { data, queue, crash, env } = isolated(t);
  const live = scratch(data, "rehearse", 1);
  const keep = join(env.TEMP, "ac-rehearse-abc123");
  mkdirSync(keep);
  const id = crash(`
    const copying=scratch(data,"rehearse",1);
    writeFileSync(join(copying.path,"before.db"),"fixture");
    const child=scratch(data,"rehearse",1);
    child.beforeChild();
    const grok=scratch(data,"grok",1);
    writeFileSync(join(data,"paths"),JSON.stringify([copying.path,child.path,grok.path]));
  `);
  const [copy, child, grok] = JSON.parse(readFileSync(join(data, "paths"), "utf8"));
  assert.ok(readdirSync(queue).some((x) => x.endsWith("." + id)));
  const checkpoint = join(data, "checkpoints");
  mkdirSync(checkpoint);
  writeFileSync(join(queue, "ac-restores-ABCdef." + id), JSON.stringify([checkpoint]));
  await retryTemporaryCleanup(data);
  assert.equal(existsSync(copy), false);
  for (const path of [child, grok, live.path, keep, checkpoint]) assert.ok(existsSync(path));
  await live.release();
  await retryTemporaryCleanup(data);
  assert.ok(!existsSync(live.path));
});

test("one start bounds cleanup, and a second can finish an interrupted backlog", async (t) => {
  const { data, queue, crash } = isolated(t);
  crash(`for (let i=0;i<35;i++) scratch(data,"rehearse",1);`);
  assert.equal(readdirSync(queue).length, 35);
  await retryTemporaryCleanup(data);
  assert.equal(readdirSync(queue).length, 3);
  await retryTemporaryCleanup(data);
  assert.deepEqual(readdirSync(queue), []);
});

test("a directory replaced even at the same path or redirected to recovery data is skipped", async (t) => {
  const { data, crash } = isolated(t);
  crash(`
    const a=scratch(data,"restores",1);
    const b=scratch(data,"rehearse",1);
    writeFileSync(join(data,"paths"),JSON.stringify([a.path,b.path]));
  `);
  const [a, b] = JSON.parse(readFileSync(join(data, "paths"), "utf8"));
  renameSync(a, a + "-original");
  renameSync(b, b + "-original");
  mkdirSync(a);
  writeFileSync(join(a, "new"), "keep");
  const backup = join(data, "checkpoints");
  mkdirSync(backup);
  writeFileSync(join(backup, "ledger.db"), "kept");
  symlinkSync(backup, b, "junction");
  const warnings = t.mock.method(console, "warn", () => {});
  await retryTemporaryCleanup(data);
  assert.equal(warnings.mock.callCount(), 2);
  assert.equal(readFileSync(join(a, "new"), "utf8"), "keep");
  assert.equal(readFileSync(join(b, "ledger.db"), "utf8"), "kept");
});

test("a transient file lock is retried, a sustained lock is recorded for the next engine", async (t) => {
  const { data, queue, crash } = isolated(t);
  crash(`
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const real=fs.rm;
    let calls=0;
    fs.rm=async (...args)=>{
      if (++calls===2) return real(...args);
      throw Object.assign(new Error("held"),{code:"EBUSY"});
    };
    syncBuiltinESMExports();
    const first=scratch(data,"grok",1);
    await first.release();
    const second=scratch(data,"grok",1);
    try { await second.release(); throw Error("released"); } catch(e) {if(e.code!=="EBUSY")throw e;}
    writeFileSync(join(data,"paths"),JSON.stringify([first.path,second.path,calls]));
  `);
  const [first, second, calls] = JSON.parse(readFileSync(join(data, "paths"), "utf8"));
  assert.equal(calls, 8);
  assert.ok(!existsSync(first) && existsSync(second));
  assert.equal(readdirSync(queue).length, 1);
  await retryTemporaryCleanup(data);
  assert.ok(!existsSync(second));
  assert.deepEqual(readdirSync(queue), []);
});

test("the temp volume has room for this copy and reserve, or refuses before writing", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const MiB = 1024 ** 2;
  const disk = { bavail: 301, bsize: MiB };
  assert.throws(() => checkTemporarySpace(102 * MiB, disk), /Insufficient temporary space/);
  checkTemporarySpace(101 * MiB, disk);
  checkTemporarySpace(101 * MiB, { ...disk, bavail: 1024 });
  assert.equal(warnings.mock.callCount(), 1);
});

test("passing Team restart, upgrade and HTTP tests leave no sibling data folders", (t) => {
  const { env } = isolated(t);
  const before = readdirSync(env.TMP);
  const run = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "--test-name-pattern=^a restart while paused:|^upgrading a ledger from before runs|^the workbench routes: the owner starts",
      "test/team-runs.test.ts",
    ],
    { env, encoding: "utf8", windowsHide: true },
  );
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /# pass 3\b/);
  assert.deepEqual(readdirSync(env.TMP), before);
});
