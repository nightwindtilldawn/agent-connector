// Offline only. Exercise the operator's HTTP composition inside a worker, using generated
// records and a scripted provider. The real one-shot reservation and account stay untouched.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { removeOwnerFixture } from "./owner-task-cleanup.mjs";

if (isMainThread) {
  for (const stage of ["complete", "bootstrap-stream", "register"]) {
    const worker = new Worker(new URL(import.meta.url), { workerData: stage });
    const report = once(worker, "message");
    const done = once(worker, "exit");
    console.log(JSON.stringify((await report)[0]));
    assert.equal((await done)[0], 0);
  }
} else {
  const temp = await realpath(tmpdir()), root = await mkdtemp(join(temp, "ac-pilot-native-"));
  const dataDir = join(root, "engine"), projectRoot = join(root, "generated-project");
  Object.assign(process.env, { AGENT_CONNECTOR_DATA: dataDir, CLAUDE_CONFIG_DIR: join(root, "empty-claude"),
    CODEX_HOME: join(root, "empty-codex"), GROK_HOME: join(root, "empty-grok"), DSH_HOME: join(root, "empty-dsh"),
    GROK_BOT_DIR: join(root, "empty-bot"), ANTIGRAVITY_HOME: join(root, "empty-antigravity") });
  const { openDb } = await import("../../src/db.ts");
  const { nativeReadTools } = await import("../../src/knowledge/claude-read-launch.ts");
  const { APPROVED_PROJECT_QUERY: query, createLoopbackClaudeTaskLauncher } = await import("../../src/knowledge/claude-task-launcher.ts");
  const { runReadWorkbench } = await import("../../operators/project-read-runtime.mjs");
  const { freePort } = await import("../../test/workbench-client.ts");
  const { startScriptedModel } = await import("./scripted-model.mjs");
  const quote = query + " generated test " + randomUUID();
  let count = 0, stopped = true;
  const controller = new AbortController(), db = openDb(":memory:");
  const model = await startScriptedModel(false, false, undefined, undefined, req => {
    const step = count++;
    const text = text => [{ type: "text", text }];
    const use = (id, name, input) => [{ type: "tool_use", id, name, input }];
    if (!step) return text("Ready.");
    if (controller.signal.aborted) return text("Stopped.");
    if (step === 1) return use("toolu_pilot_search", nativeReadTools[0], { query });
    const last = req.messages.filter(m => m.role === "user").at(-1).content.find(b => b.type === "tool_result");
    assert.ok(last && !last.is_error);
    const value = JSON.parse(typeof last.content === "string" ? last.content : last.content[0].text);
    if (step === 2) { assert.equal(value.matches.length, 1); return use("toolu_pilot_read", nativeReadTools[1], value.matches[0]); }
    assert.equal(step, 3); assert.equal(value.source.quote, quote);
    return text(value.source.quote);
  });
  try {
    await mkdir(dataDir); await mkdir(projectRoot);
    const result = await runReadWorkbench({ root, dataDir, db, projectRoot, port: await freePort(), signal: controller.signal,
      setStopped(value) { stopped = value; }, quote, createLauncher(host) {
        return createLoopbackClaudeTaskLauncher({ ...host, modelUrl: model.url, modelToken: model.token,
          checkpoint(stage) { if (stage === workerData) controller.abort(); } });
      } });
    assert.equal(result.state, workerData === "complete" ? "completed" : "stopped");
    assert.equal(db.prepare("SELECT profile FROM knowledge_read_settings").get().profile, null);
    assert.ok(!db.prepare("SELECT 1 FROM knowledge_read_units WHERE revoked=0").get());
    assert.ok(!model.failure());
    parentPort.postMessage({ case: workerData, ...result });
  } finally {
    await model.close(); db.close();
    await removeOwnerFixture(root, temp, stopped);
  }
}
