import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directoryId } from "../src/messaging/project-consent.ts";
import { diagnosticPin, temporaryDirectory } from "../src/windows-installation.ts";
import { processPipes } from "../src/grok-native-process.ts";

test("cold native checks yield to shutdown and recheck the directory before using a fixed volume", { skip: process.platform !== "win32" }, async (t) => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-drive-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(directoryId(root, false), null);
  const quit = new AbortController();
  const pending = diagnosticPin(root, quit.signal);
  // A synchronous probe would have qualified the volume before returning.
  const before = directoryId(root, false);
  quit.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(before, null);
  assert.equal(directoryId(root, false), null);
  await assert.rejects(temporaryDirectory("ac-aborted-", quit.signal), { name: "AbortError" });
  // Cancelling an opening native session must stop the probe too. This
  // nonexistent fixture never gets as far as staging an executable.
  const start = new AbortController();
  const pipes = processPipes(
    { executable: join(root, "fixture.exe"), home: root, build: "0".repeat(64), kind: "windows-fixture", current: () => true },
    root,
    "synthetic",
  );
  const opening = pipes.open({ key: {} as never, signal: start.signal, current: () => true, disconnected() {}, promptWindowMs: 30_000 });
  start.abort();
  await assert.rejects(opening, { name: "AbortError" });
  await pipes.stop();
  assert.equal(directoryId(root, false), null);
  const changed = join(root, "changed");
  mkdirSync(changed);
  const checking = diagnosticPin(changed);
  const another = new AbortController();
  const abandon = diagnosticPin(root, another.signal);
  const keep = diagnosticPin(root);
  another.abort();
  renameSync(changed, join(root, "old"));
  mkdirSync(changed);
  await assert.rejects(abandon, { name: "AbortError" });
  await assert.rejects(checking, /Unqualified|Changed/);
  const pinned = await keep;
  assert.equal(pinned.id, directoryId(root, false));
  assert.equal(pinned.current(), true);
  const prior = await diagnosticPin(changed);
  renameSync(changed, join(root, "new"));
  mkdirSync(changed);
  assert.equal(prior.current(), false);
  await assert.rejects(diagnosticPin(root, quit.signal), { name: "AbortError" });
});
