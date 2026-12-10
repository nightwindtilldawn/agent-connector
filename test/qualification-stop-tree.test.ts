import assert from "node:assert/strict";
import test from "node:test";
import { stopTree } from "../experiments/claude-qualification/stop-tree.mjs";

const never = new Promise<void>(() => {});
const exited = Promise.resolve();
const kill = (status: number) => async () => status;

test("a timed-out arm counts as stopped only if the tree kill succeeds and the root exit is seen", async () => {
  assert.equal(await stopTree(1, exited, { kill: kill(0), deadlineMs: 200 }), true);
  // An unsuccessful kill can leave descendants running, even when the root itself has already exited.
  assert.equal(await stopTree(1, never, { kill: kill(1), deadlineMs: 200 }), false);
  assert.equal(await stopTree(1, exited, { kill: kill(128), deadlineMs: 200 }), false);
  assert.equal(await stopTree(1, exited, { kill: kill(-1), deadlineMs: 200 }), false);
});

test("the kill and the exit confirmation share one deadline", async () => {
  const started = Date.now();
  // A kill that never returns is not waited for past the deadline.
  assert.equal(await stopTree(1, exited, { kill: () => never, deadlineMs: 150 }), false);
  // A successful kill without an observed exit fails at the same deadline, not a fresh one.
  const slowKill = () => new Promise<number>((resolve) => setTimeout(() => resolve(0), 100));
  assert.equal(await stopTree(1, never, { kill: slowKill, deadlineMs: 150 }), false);
  assert.ok(Date.now() - started < 1000);
});
