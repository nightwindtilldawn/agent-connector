import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findExecutable } from "../src/quotas.ts";
import { codexExecutable } from "../src/agents/codex-hook-review.ts";

test("the Codex app's program is found again after an update removes the folder it was in", { skip: process.platform !== "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-exe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const install = (version: string) => {
    const folder = join(root, version);
    mkdirSync(join(folder, "app", "resources"), { recursive: true });
    writeFileSync(join(folder, "app", "resources", "codex.exe"), "");
    return folder;
  };
  const before = install("1");
  let asked = 0;
  const where = (folder: string) => () => {
    asked++;
    return folder;
  };
  const first = codexExecutable(null, where(before));
  assert.equal(first, join(before, "app", "resources", "codex.exe"));
  // The active package can change before the old copy disappears.
  const after = install("2");
  assert.equal(codexExecutable(null, where(after)), join(after, "app", "resources", "codex.exe"));
  assert.equal(asked, 2);
  // The update removes the old folder: the next call finds the new copy, not a path that can't start.
  rmSync(before, { recursive: true });
  assert.equal(codexExecutable(null, where(after)), join(after, "app", "resources", "codex.exe"));
  assert.equal(asked, 3);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  rmSync(after, { recursive: true });
  assert.equal(codexExecutable(null, where("")), null);
  const updated = install("3");
  t.mock.timers.tick(16_000);
  assert.equal(codexExecutable(null, where(updated)), join(updated, "app", "resources", "codex.exe"));
  // A program on PATH still comes first.
  assert.equal(codexExecutable("C:\\tools\\codex.exe", where(after)), "C:\\tools\\codex.exe");
});

test("the executable cache follows a replacement on PATH", { skip: process.platform !== "win32" }, (t) => {
  // Windows CI can supply an 8.3 TEMP alias while where.exe returns its full name.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-where-"))),
    old = process.env.PATH;
  t.after(() => {
    process.env.PATH = old;
    rmSync(root, { recursive: true, force: true });
  });
  const a = join(root, "old"),
    b = join(root, "new");
  mkdirSync(a);
  mkdirSync(b);
  const name = "ac-test-executable";
  writeFileSync(join(a, name + ".exe"), "");
  writeFileSync(join(b, name + ".exe"), "");
  process.env.PATH = [a, b, old].join(";");
  assert.equal(realpathSync.native(findExecutable(name)!), join(a, name + ".exe"));
  rmSync(a, { recursive: true });
  assert.equal(realpathSync.native(findExecutable(name)!), join(b, name + ".exe"));
});
