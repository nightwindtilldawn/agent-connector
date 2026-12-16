import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb } from "../src/db.ts";
import { ClaudeMemoryAdmission } from "../src/knowledge/claude-admission.ts";
import { type ClaudeReadTask, PILOT_AUDIENCE } from "../src/knowledge/claude-read-pilot.ts";
import {
  createLoopbackWorkbenchClaudeTaskLauncher,
  createWorkbenchClaudeTaskLauncher,
  LOOPBACK_WORKBENCH_READ_PROFILE,
  WORKBENCH_CLAUDE_OBSERVE_PROFILE,
  WORKBENCH_CLAUDE_READ_PROFILE,
} from "../src/knowledge/claude-task-launcher.ts";
import { AgentAccess } from "../src/messaging/access.ts";

test("workbench task preflight requires its own live enrollment, owner audience and subscription profile", { skip: process.platform !== "win32" }, async () => {
  const temp = await realpath(tmpdir());
  const fixture = await mkdtemp(join(temp, "ac-workbench-launch-")),
    project = join(fixture, "project"),
    dataDir = join(fixture, "engine");
  await mkdir(project);
  await mkdir(dataDir);
  const server = join(dataDir, "server.json");
  await writeFile(server, JSON.stringify({ pid: process.pid, port: 1 }), { flag: "wx" });
  const db = openDb(":memory:");
  const enrolled = { id: randomUUID(), root: project, available: true };
  let current: typeof enrolled | null = enrolled;
  const host = { dataDir, admission: new ClaudeMemoryAdmission(new AgentAccess(db)), currentProject: () => current };
  const run = createWorkbenchClaudeTaskLauncher(host);
  const task: ClaudeReadTask = {
    enrollment: enrolled.id,
    workspace: project,
    audience: PILOT_AUDIENCE,
    profile: WORKBENCH_CLAUDE_READ_PROFILE,
    unit: randomUUID(),
    prompt: "Read the approved test note.",
    signal: new AbortController().signal,
    expiresAt: Date.now() + 90000,
    ready: () => assert.fail("Unexpected grant."),
  };
  const local = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = join(fixture, "missing");
    for (const prompt of [task.prompt, "A second owner task using this collection."]) {
      await assert.rejects(run({ ...task, prompt }), /Billing cannot be verified before native launch/);
    }
    const observe = createWorkbenchClaudeTaskLauncher({ ...host, observations: true });
    await assert.rejects(observe({ ...task, profile: WORKBENCH_CLAUDE_OBSERVE_PROFILE }), /Billing cannot be verified before native launch/);
    const shuttingDown = new AbortController();
    const duringLookup = createWorkbenchClaudeTaskLauncher({
      ...host,
      shutdownSignal: shuttingDown.signal,
      currentProject() {
        shuttingDown.abort();
        return enrolled;
      },
    });
    await assert.rejects(duringLookup(task), /Claude task launch unavailable/);
    const stopped = createWorkbenchClaudeTaskLauncher({
      ...host,
      shutdownSignal: shuttingDown.signal,
      currentProject: () => assert.fail("Shutdown must precede enrollment lookup and subscription preflight."),
    });
    await assert.rejects(stopped(task), /Claude task launch unavailable/);
    for (const changed of [
      { enrollment: randomUUID() },
      { workspace: fixture },
      { profile: LOOPBACK_WORKBENCH_READ_PROFILE },
      { audience: randomUUID() },
      { prompt: " " },
      { prompt: "x".repeat(4001) },
      { expiresAt: NaN },
      { signal: AbortSignal.abort() },
    ]) {
      await assert.rejects(run({ ...task, ...changed }), /Claude task launch unavailable/);
    }
    current = { ...enrolled, available: false };
    await assert.rejects(run(task), /Claude task launch unavailable/);
    current = null;
    await assert.rejects(run(task), /Claude task launch unavailable/);
    current = enrolled;
    assert.throws(() => createLoopbackWorkbenchClaudeTaskLauncher({ ...host, modelUrl: "https://example.invalid", modelToken: randomUUID() }), /unavailable/);
    const loopback = createLoopbackWorkbenchClaudeTaskLauncher({ ...host, modelUrl: "http://127.0.0.1:1", modelToken: randomUUID() });
    await assert.rejects(loopback(task), /Claude task launch unavailable/);
    // Even with the loopback profile, an ordinary engine directory is outside the generated integration fixture.
    await assert.rejects(loopback({ ...task, profile: LOOPBACK_WORKBENCH_READ_PROFILE }), /Claude task launch unavailable/);
  } finally {
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
    db.close();
    await unlink(server);
    await rmdir(dataDir);
    await rmdir(project);
    await rmdir(fixture);
  }
});
