// A real admitted search is in flight at shutdown. The generated model deliberately
// holds its response so the process cannot accidentally demonstrate idle shutdown.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { readServerFile } from "../../app/engine.mjs";
import { freePort } from "../../test/workbench-client.ts";
import { nativeReadTools } from "../../src/knowledge/claude-read-launch.ts";
import { startScriptedModel } from "./scripted-model.mjs";
import { client, fixtureHomes, startFixtureWorkbench } from "./workbench-read-fixture.mjs";

const control = "/api/v1/knowledge/claude-task";
const localScratch = async temp => (await readdir(temp)).filter(name => name.startsWith("ac-workbench-claude-"));
const bounded = (work, ms, label) => Promise.race([work, delay(ms, null, { ref: false }).then(() => { throw Error(label); })]);

async function engineChild() {
  const [setup] = await once(process, "message");
  const root = await realpath(dirname(process.env.AGENT_CONNECTOR_DATA));
  assert.ok(dirname(root) === await realpath(tmpdir()) && basename(root).startsWith("ac-workbench-test-"));
  assert.match(setup.modelUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  const { openDb } = await import("../../src/db.ts");
  const db = openDb(join(root, "engine", "ledger.db"));
  const { bearer } = await startFixtureWorkbench({ root, db, port: setup.port,
    offline: { modelUrl: setup.modelUrl, modelToken: setup.modelToken }, externalShutdown: true });
  if (setup.beforeIdentification) {
    // Observe the real subprocess spawn before the host can record a relay lifetime.
    channel("child_process").subscribe(({ process: native }) => native.once("spawn", () => {
      if (basename(native.spawnfile).toLowerCase() !== "claude.exe") return;
      process.send({ fixtureEvent: "native-spawn" });
      process.emit("SIGTERM");
    }));
  }
  process.on("message", message => {
    if (message.type === "fixture-sigterm-callback") process.emit("SIGTERM");
  });
  process.send({ bearer });
}

function checkLedger(file, unit, debits) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(unit)?.revoked, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit).n, debits);
    assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_units WHERE revoked=0").get().n, 0);
  } finally { db.close(); }
}

async function caseRun(temp, method) {
  const beforeIdentification = method === "pre-identification";
  const root = await mkdtemp(join(temp, "ac-workbench-test-")), dataDir = join(root, "engine"), project = join(root, "project");
  const ledger = join(dataDir, "ledger.db"), enrollment = randomUUID(), item = randomUUID();
  const query = "Shutdown fixture " + randomUUID(), quote = query + " " + randomUUID();
  const viewPath = control + "?enrollment=" + enrollment + "&item=" + item;
  await mkdir(dataDir); await mkdir(project);
  let previous, elapsed;
  for (const restart of [false, true]) {
    let step = 0;
    const admitted = Promise.withResolvers(), release = Promise.withResolvers();
    const text = value => [{ type: "text", text: value }];
    const tool = (id, name, input) => [{ type: "tool_use", id, name, input }];
    const model = await startScriptedModel(false, false, undefined, undefined, async req => {
      switch (step++) {
        case 0: return text("Ready.");
        case 1: return tool("toolu_shutdown_search", nativeReadTools[0], { query });
        case 2: {
          const raw = req.messages.at(-1).content.find(b => b.type === "tool_result");
          assert.ok(raw && !raw.is_error);
          const value = JSON.parse(typeof raw.content === "string" ? raw.content : raw.content[0].text);
          assert.equal(value.matches.length, 1); assert.equal(value.matches[0].revision, item);
          admitted.resolve();
          if (!restart) { await release.promise; return text("Fixture response released after exit."); }
          return tool("toolu_shutdown_read", nativeReadTools[1], value.matches[0]);
        }
        case 3: {
          const raw = req.messages.at(-1).content.find(b => b.type === "tool_result");
          assert.ok(raw && !raw.is_error);
          const value = JSON.parse(typeof raw.content === "string" ? raw.content : raw.content[0].text);
          assert.equal(value.source.quote, quote);
          return text(value.source.quote);
        }
        default: throw Error("Unexpected model turn.");
      }
    });
    const port = await freePort();
    const env = { ...fixtureHomes(root), TEMP: temp, TMP: temp, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot,
      PATH: [join(process.env.SystemRoot, "System32"), join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";") };
    const child = fork(new URL(import.meta.url), ["--fixture-engine"], { cwd: root, env, execArgv: [], silent: true, windowsHide: true });
    child.stdout.resume();
    let teardownRefused = false;
    createInterface({ input: child.stderr }).on("line", line => { if (line === "[engine] task shutdown failed") teardownRefused = true; });
    const exit = once(child, "exit");
    const closed = once(child, "close");
    try {
      const ready = once(child, "message");
      child.send({ port, modelUrl: model.url, modelToken: model.token, beforeIdentification });
      const [{ bearer }] = await bounded(ready, 10000, "Generated engine startup timed out.");
      const owner = client("http://127.0.0.1:" + port, bearer);
      const ok = async (url, body) => { const reply = await owner(url, body); assert.equal(reply.status, 200); return reply.body; };
      if (!restart) {
        const placed = await ok("/api/v1/messaging/projects", { action: "register", path: project });
        await ok("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: placed.root });
        await ok("/api/v1/knowledge/records", { action: "submit", enrollment, item, id: item, predecessor: null, body: quote });
        const view = await ok(viewPath);
        await ok(control, { action: "trust", launchProfile: view.launchProfile, epoch: null });
        await ok(control, { action: "collection", enrollment, collection: null, name: "Shutdown selection", includeNew: false });
        const pending = await ok(viewPath);
        await ok(control, { action: "classify", enrollment, collection: pending.collection.id, items: [item], share: true });
      }
      const selected = await ok(viewPath);
      assert.deepEqual(selected.units, []); assert.deepEqual(selected.collection.classified, [item]);
      const spawnMarker = beforeIdentification && once(child, "message");
      const answer = owner(control, { action: "run", enrollment, epoch: selected.epoch, collection: selected.collection.id,
        prompt: "Use the selected generated evidence and return its quote." }).catch(() => null);
      if (beforeIdentification) {
        const [event] = await bounded(spawnMarker, 15000, "Native process did not start.");
        assert.equal(event.fixtureEvent, "native-spawn");
        const [code] = await bounded(closed, 5000, "Unconfirmed teardown missed shutdown deadline.");
        assert.equal(code, 1);
        assert.equal(teardownRefused, true, "Expected cleanup failure, not the outer deadline.");
        const result = await answer;
        assert.ok(result === null || (result.status === 409 && !("answer" in result.body)));
        assert.equal(step, 0); assert.equal(model.requests.messages, 0);
        assert.equal(readServerFile(dataDir), null);
        assert.equal((await localScratch(temp)).length, 1);
        const db = new DatabaseSync(ledger, { readOnly: true });
        try {
          assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_debits").get().n, 0);
          assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action='knowledge-grant'").get().n, 0);
        } finally { db.close(); }
        return { method, exitCode: code, shutdownRejected: true, modelRequests: 0, grants: 0, debits: 0, retainedNativeScratch: 1 };
      }
      if (restart) {
        const result = await answer;
        assert.equal(result?.status, 200); assert.equal(result.body.answer, quote);
      } else {
        await bounded(Promise.race([admitted.promise, answer.then(() => { throw Error("Owner request ended before admitted search."); })]), 35000, "Missing native search.");
        const live = await ok(viewPath);
        assert.equal(live.units.length, 1); assert.equal(live.units[0].unit, live.active.unit);
        previous = live.active.unit;
        assert.equal((await localScratch(temp)).length, 1);
        if (method === "sigterm-callback") {
          await ok(control, { action: "stop", unit: previous });
          assert.deepEqual((await ok(viewPath)).units, []);
          assert.equal((await localScratch(temp)).length, 1, "Expected a stopped but still-draining child.");
        }
      }
      const at = performance.now();
      child.send({ type: !restart && method === "sigterm-callback" ? "fixture-sigterm-callback" : "shutdown" });
      const [code] = await bounded(exit, 5000, "Engine did not drain within the desktop shutdown deadline.");
      assert.equal(code, 0);
      if (!restart) {
        elapsed = Math.round(performance.now() - at);
        const result = await answer;
        assert.ok(result === null || (result.status === 409 && !("answer" in result.body)));
        assert.equal(step, 3);
      }
      assert.equal(model.failure(), undefined);
      assert.equal(readServerFile(dataDir), null);
      assert.deepEqual(await localScratch(temp), []);
      checkLedger(ledger, previous, 1);
      if (restart) {
        assert.equal(step, 4);
        const db = new DatabaseSync(ledger, { readOnly: true });
        let fresh;
        try {
          const units = db.prepare("SELECT unit FROM knowledge_read_units WHERE unit!=?").all(previous);
          assert.equal(units.length, 1);
          fresh = units[0].unit;
        } finally { db.close(); }
        checkLedger(ledger, fresh, 2);
      }
    } finally {
      release.resolve();
      if (child.exitCode === null && child.signalCode === null) {
        if (child.connected) child.send({ type: "shutdown" });
        try { await bounded(exit, 6000, "Fixture child retained."); }
        catch { child.kill(); await bounded(exit, 3000, "Fixture child did not exit."); }
      }
      await model.close();
    }
  }
  return { method, shutdownMs: elapsed, previousDebits: 1, previousRevoked: true, restartDebits: 2,
    freshAnswer: true, scratchAfterShutdown: 0, scratchAfterRestart: 0 };
}

if (process.platform !== "win32") throw Error("Run this offline fixture on Windows.");
if (process.send && process.argv[2] === "--fixture-engine") await engineChild();
else if (process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--pre-identification")) {
  const temp = await realpath(tmpdir()), isolated = await mkdtemp(join(temp, "ac-workbench-shutdown-"));
  try {
    const methods = process.argv[2] ? ["pre-identification"] : ["ipc", "sigterm-callback"];
    for (const method of methods) console.log(JSON.stringify(await caseRun(isolated, method)));
  } finally {
    if ((await localScratch(isolated)).length === 0 && await realpath(isolated) === isolated && dirname(isolated) === temp && basename(isolated).startsWith("ac-workbench-shutdown-")) {
      await rm(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } else console.error("Retained generated fixture directory under TEMP:", basename(isolated));
  }
} else throw Error("Run this offline fixture without arguments.");
