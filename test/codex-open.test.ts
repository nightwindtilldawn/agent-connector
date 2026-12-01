// Whether a Codex thread is loaded: Codex keeps its writer lock file open, so an exclusive open fails.
// Node 24 no longer exposes the exclusive-open flag; without it every thread looked closed.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "ac-codex-open-"));
process.env.CODEX_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

test("a thread whose lock file is held is open; released, or never locked, it isn't", { skip: process.platform !== "win32" }, async () => {
  const { codexThreadOpen, EXCLUSIVE_OPEN } = await import("../src/agents/codex-send.ts");
  const thread = "01a23090-8a30-77d3-ba46-67ea5bcb353a";
  mkdirSync(join(home, "thread-writer-locks"));
  const lock = join(home, "thread-writer-locks", `${thread}.lock`);
  writeFileSync(lock, "");
  assert.equal(codexThreadOpen(thread), false, "nobody holds it");
  const fd = openSync(lock, constants.O_RDWR | EXCLUSIVE_OPEN); // as Codex does while the thread is loaded
  try {
    assert.equal(codexThreadOpen(thread), true);
  } finally {
    closeSync(fd);
  }
  assert.equal(codexThreadOpen(thread), false, "released");
  assert.equal(codexThreadOpen("01a23090-0000-77d3-ba46-67ea5bcb353a"), false, "no lock file");
  assert.equal(codexThreadOpen("not-a-thread"), false);
});
