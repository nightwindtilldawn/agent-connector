import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
  const where = (folder: string) => () => (asked++, folder);
  const first = codexExecutable(null, where(before));
  assert.equal(first, join(before, "app", "resources", "codex.exe"));
  // While that copy is there, Windows isn't asked again.
  const after = install("2");
  assert.equal(codexExecutable(null, where(after)), first);
  assert.equal(asked, 1);
  // The update removes the old folder: the next call finds the new copy, not a path that can't start.
  rmSync(before, { recursive: true });
  assert.equal(codexExecutable(null, where(after)), join(after, "app", "resources", "codex.exe"));
  assert.equal(asked, 2);
  // A program on PATH still comes first.
  assert.equal(codexExecutable("C:\\tools\\codex.exe", where(after)), "C:\\tools\\codex.exe");
});
