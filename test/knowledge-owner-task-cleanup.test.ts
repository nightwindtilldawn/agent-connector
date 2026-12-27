import "./empty-homes.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeOwnerFixture, runOwnerTask } from "../operators/owner-task-cleanup.mjs";
import { tempDir } from "./temp-dir.ts";

test("both operator modules load without starting a client and qualification shares their cleanup", async (t) => {
  process.env.AGENT_CONNECTOR_DATA = tempDir(t, "ac-operator-import-");
  const legacy = await import("../experiments/claude-qualification/owner-task-cleanup.mjs");
  assert.equal(legacy.removeOwnerFixture, removeOwnerFixture);
  assert.equal(legacy.runOwnerTask, runOwnerTask);
  await import("../operators/claude-project-read.mjs");
  assert.equal(typeof (await import("../operators/project-read-runtime.mjs")).runProjectRead, "function");
});

test("an operator that cannot load its runtime removes its unused fixture", { skip: process.platform !== "win32" }, async (t) => {
  const temp = tempDir(t, "ac-operator-import-");
  // Leave the runtime out of the copy. The worker cannot reach a client, an account or a reservation.
  const command = "claude-project-read.mjs";
  const files = [command, "project-read-reservation.mjs", "owner-task-cleanup.mjs"];
  for (const file of files) await copyFile(new URL(`../operators/${file}`, import.meta.url), join(temp, file));
  assert.throws(
    () =>
      execFileSync(process.execPath, [join(temp, command), "--run-approved-project-read"], {
        cwd: temp,
        windowsHide: true,
        timeout: 15_000,
        stdio: "pipe",
        env: { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp, LOCALAPPDATA: temp },
      }),
    (error: Error & { stdout: Buffer }) => {
      const report = JSON.parse(error.stdout.toString().trim().split("\n").at(-1)!);
      assert.deepEqual(report, { state: "incomplete", stage: "preflight", consumed: false });
      return true;
    },
  );
  assert.deepEqual((await readdir(temp)).sort(), files.sort());
});

test("cleanup refuses aliases, different parents and prefixes, and unconfirmed shutdown after a failed task", async (t) => {
  const temp = tempDir(t, "ac-operator-paths-");
  const root = await mkdtemp(join(temp, "ac-pilot-native-"));
  const other = await mkdtemp(join(temp, "other-"));
  await assert.rejects(removeOwnerFixture(root + "/.", temp, true), assert.AssertionError);
  await assert.rejects(removeOwnerFixture(root, other, true), assert.AssertionError);
  await assert.rejects(removeOwnerFixture(other, temp, true), assert.AssertionError);
  let stopped = true;
  await assert.rejects(
    runOwnerTask(
      root,
      (value: boolean) => {
        stopped = value;
      },
      async () => {
        throw new Error("lost reply");
      },
    ),
    /lost reply/,
  );
  assert.equal(stopped, false);
  await assert.rejects(removeOwnerFixture(root, temp, stopped), /shutdown was unconfirmed/);
  await access(root);
  await access(other);
});

test("an expected 409 cannot pass qualification or remove retained task evidence", async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-pilot-native-"));
  const dir = join(root, "task-retained");
  await mkdir(dir);
  const evidence = join(dir, "evidence");
  await writeFile(evidence, "generated", { flag: "wx" });
  let stopped = true;
  try {
    await assert.rejects(
      runOwnerTask(
        root,
        (value: boolean) => {
          stopped = value;
        },
        async () => ({ status: 409 }),
      ),
      /shutdown was unconfirmed/,
    );
    assert.equal(stopped, false);
    // Outer cleanup also checks the filesystem independently of the per-run flag.
    await assert.rejects(removeOwnerFixture(root, temp, true), /shutdown was unconfirmed/);
    assert.equal(await readFile(evidence, "utf8"), "generated");
  } finally {
    await rm(evidence);
    await rmdir(dir);
    await removeOwnerFixture(root, temp, true);
  }
});

test("a preflight refusal with no launched task can safely clean the outer fixture", async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-pilot-native-"));
  let stopped = false;
  const reply = await runOwnerTask(
    root,
    (value: boolean) => {
      stopped = value;
    },
    async () => ({ status: 409 }),
  );
  assert.equal(reply.status, 409);
  assert.equal(stopped, true);
  await removeOwnerFixture(root, temp, stopped);
  await assert.rejects(access(root), { code: "ENOENT" });
});
