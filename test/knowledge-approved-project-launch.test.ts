import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.ts";
import { ClaudeMemoryAdmission } from "../src/knowledge/claude-admission.ts";
import { type ClaudeReadTask, PILOT_AUDIENCE } from "../src/knowledge/claude-read-pilot.ts";
import { APPROVED_PROJECT_PROFILE, APPROVED_PROJECT_READ, createApprovedProjectReadLauncher } from "../src/knowledge/claude-task-launcher.ts";
import { AgentAccess } from "../src/messaging/access.ts";

test("one-shot operator pins the enrolled project, task and recipient before subscription preflight", { skip: process.platform !== "win32" }, async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-pilot-native-"));
  const projectRoot = await mkdtemp(join(temp, "ac-approved-project-"));
  const dataDir = join(root, "engine");
  await mkdir(dataDir);
  const server = join(dataDir, "server.json");
  await writeFile(server, JSON.stringify({ pid: process.pid, port: 1 }), { flag: "wx" });
  const db = openDb(":memory:");
  const host = {
    root,
    dataDir,
    projectRoot,
    enrollment: randomUUID(),
    profile: APPROVED_PROJECT_PROFILE,
    admission: new ClaudeMemoryAdmission(new AgentAccess(db)),
  };
  const task: ClaudeReadTask = {
    enrollment: host.enrollment,
    workspace: projectRoot,
    audience: PILOT_AUDIENCE,
    profile: host.profile,
    unit: randomUUID(),
    prompt: APPROVED_PROJECT_READ,
    signal: new AbortController().signal,
    expiresAt: Date.now() + 60000,
    ready: () => assert.fail("Unexpected grant."),
  };
  const argv = process.argv,
    local = process.env.LOCALAPPDATA;
  try {
    // Positive coverage ends at the real missing-profile check, before Claude or any provider can start.
    process.env.LOCALAPPDATA = join(root, "absent");
    assert.throws(() => createApprovedProjectReadLauncher(host), /unavailable/);
    process.argv = [argv[0], fileURLToPath(new URL("../operators/claude-project-read.mjs", import.meta.url)), "--run-approved-project-read"];
    for (const changed of [{ profile: "0".repeat(64) }, { enrollment: "" }, { projectRoot: root }, { projectRoot: join(projectRoot, "missing") }]) {
      assert.throws(() => createApprovedProjectReadLauncher({ ...host, ...changed }), /unavailable/);
    }
    for (const changed of [
      { enrollment: randomUUID() },
      { workspace: dataDir },
      { audience: randomUUID() },
      { profile: "0".repeat(64) },
      { prompt: "Search another collection" },
      { expiresAt: 0 },
      { signal: AbortSignal.abort() },
    ]) {
      const launch = createApprovedProjectReadLauncher(host);
      await assert.rejects(launch({ ...task, ...changed }), /Claude task launch unavailable/);
      await assert.rejects(launch(task), /Claude task launch unavailable/);
    }
    const launch = createApprovedProjectReadLauncher(host);
    const [first, concurrent] = await Promise.allSettled([launch(task), launch(task)]);
    assert.equal(first.status, "rejected");
    assert.match(first.reason.message, /Dedicated native profile missing or redirected/);
    assert.equal(concurrent.status, "rejected");
    assert.match(concurrent.reason.message, /Claude task launch unavailable/);
  } finally {
    process.argv = argv;
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
    db.close();
    await unlink(server);
    await rmdir(dataDir);
    await rmdir(root);
    await rmdir(projectRoot);
  }
});
