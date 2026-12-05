import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeOwnerFixture, runOwnerTask } from "../experiments/claude-qualification/owner-task-cleanup.mjs";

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
