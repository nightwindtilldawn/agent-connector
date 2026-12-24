// Runs in its own process, so the drive of the temporary folder has not been checked yet.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directoryId } from "../src/messaging/project-consent.ts";
import { museProcessPipes } from "../src/muse-native-process.ts";

test("cancelling a Muse launch ends its pending drive check and creates nothing", { skip: process.platform !== "win32" }, async (t) => {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, "ac-muse-signal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folders = () => readdirSync(temp).filter((name) => name.startsWith("ac-muse-job-"));
  const before = folders();
  assert.equal(directoryId(root, false), null);
  // The test program's name passes the launcher's own check. The file is never reached.
  const pipes = museProcessPipes(
    { executable: join(root, "fixture.exe"), home: root, build: "0".repeat(64), kind: "windows-fixture", current: () => true },
    root,
  );
  const start = new AbortController();
  const opening = pipes.open({ key: {} as never, signal: start.signal, promptWindowMs: 30_000, current: () => true, disconnected() {} });
  start.abort();
  await assert.rejects(opening, { name: "AbortError" });
  await pipes.stop();
  // A check that ran on after the cancel would have qualified the drive and made a launch folder.
  assert.equal(directoryId(root, false), null);
  assert.deepEqual(folders(), before);
  // The same object can start again afterwards: the cancelled launch holds nothing.
  await assert.rejects(pipes.open({ key: {} as never, signal: start.signal, promptWindowMs: 30_000, current: () => true, disconnected() {} }), {
    name: "AbortError",
  });
});
