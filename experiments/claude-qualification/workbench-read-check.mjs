// Windows-only native integration check. Every ledger, profile and model response is disposable.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { appBearer, readServerFile, readWorkbenchKey, stopEngine } from "../../app/engine.mjs";
import { freePort } from "../../test/workbench-client.ts";
import { startScriptedModel } from "./scripted-model.mjs";
import { client, fixtureHomes, startFixtureWorkbench } from "./workbench-read-fixture.mjs";

const control = "/api/v1/knowledge/claude-task";
const deployed = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

async function checkStartup(root, enabled) {
  const port = await freePort(), homes = fixtureHomes(root), dataDir = homes.AGENT_CONNECTOR_DATA;
  await mkdir(dataDir, { recursive: true });
  const env = { ...homes, AGENT_CONNECTOR_PORT: String(port), HOME: root, USERPROFILE: root,
    PATH: join(process.env.SystemRoot, "System32"), SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root };
  const child = fork(deployed, enabled ? ["--claude-memory-reads"] : [], { cwd: root, env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  const exit = once(child, "exit");
  try {
    let info;
    for (let i = 0; i < 100 && child.exitCode === null; i++) {
      info = readServerFile(dataDir);
      if (info?.pid === child.pid) break;
      await delay(50);
    }
    assert.equal(info?.pid, child.pid, "engine did not publish readiness");
    const owner = client("http://127.0.0.1:" + port, appBearer(readWorkbenchKey(dataDir), info));
    assert.equal((await owner(control, undefined, false)).status, 401);
    const view = await owner(control);
    assert.equal(view.status, 200);
    assert.equal(view.body.available, enabled);
    if (enabled) {
      assert.equal(view.body.profile, null);
      assert.equal(view.body.taskMs, 90000);
      assert.deepEqual(view.body.units, []);
      assert.match(view.body.launchProfile, /^[0-9a-f]{64}$/);
    } else assert.equal((await owner(control, { action: "trust" })).status, 403);
  } finally {
    assert.equal(await stopEngine({ child, dataDir, exit }), "clean");
    assert.equal(readServerFile(dataDir), null);
  }
}

// With `observe`, the engine enables unverified observations and the owner opts this task in. Claude then files
// one observation through the relay on a span of the revision it read. `genuine` replaces the scripted model with the
// dedicated first-party subscription through the deployment's own observe-profile launcher, on generated records.
async function checkTask(root, localTemp, observe, genuine) {
  const { openDb } = await import("../../src/db.ts");
  const { nativeObserveTools, nativeReadTools } = await import("../../src/knowledge/claude-read-launch.ts");
  const { AuditLog } = await import("../../src/messaging/audit.ts");
  const enrollment = randomUUID(), revision = randomUUID(), withheld = randomUUID();
  // A genuine model repeats plain sentences reliably; random identifiers are for the scripted arms.
  const query = genuine ? "generated observation sample" : "Generated fixture " + randomUUID();
  const visible = query + (genuine ? " records a ninety second limit for synthetic tasks." : " shared " + randomUUID());
  const hidden = query + (genuine ? " is an owner only note about a private schedule." : " owner-only " + randomUUID());
  const viewPath = control + "?enrollment=" + enrollment + "&item=" + revision + "&item=" + withheld;
  const workspace = join(root, "project"), dataDir = join(root, "engine");
  await mkdir(workspace); await mkdir(dataDir);
  let phase = 0, unit, server, owner, receipt;
  const cited = { start: 0, end: Array.from(query).length };
  const db = openDb(join(dataDir, "ledger.db"));
  const model = genuine ? null : await startScriptedModel(false, false, undefined, undefined, async req => {
    const stage = phase++, history = JSON.stringify(req.messages);
    const text = value => [{ type: "text", text: value }];
    const tool = (id, name, input) => [{ type: "tool_use", id, name, input }];
    assert.ok(!history.includes(hidden));
    if (stage < 3) assert.ok(!history.includes(visible));
    if (stage === 0) {
      assert.equal((await readdir(localTemp)).filter(name => name.startsWith("ac-workbench-claude-")).length, 1);
      assert.deepEqual((await owner(viewPath)).body.units, []);
      return text("Ready.");
    }
    if (stage === 1) return tool("toolu_generated_search", nativeReadTools[0], { query });
    const input = req.messages.filter(m => m.role === "user").at(-1).content.find(b => b.type === "tool_result");
    assert.ok(input && !input.is_error);
    const result = JSON.parse(typeof input.content === "string" ? input.content : input.content[0].text);
    const view = (await owner(viewPath)).body;
    assert.equal(view.units.length, 1);
    assert.equal(view.units[0].unit, view.active.unit);
    assert.equal(view.units[0].enrollment, enrollment);
    unit = view.active.unit;
    if (stage === 2) {
      assert.deepEqual(result.matches, [{ revision, digest: createHash("sha256").update(visible).digest("hex") }]);
      return tool("toolu_generated_read", nativeReadTools[1], result.matches[0]);
    }
    if (stage === 3) {
      assert.equal(result.source.quote, visible);
      if (!observe) return text(result.source.quote);
      return tool("toolu_generated_propose", nativeObserveTools[2], { revision, digest: createHash("sha256").update(visible).digest("hex"), ...cited });
    }
    assert.ok(observe);
    assert.equal(stage, 4);
    receipt = result;
    return text(visible);
  });
  try {
    const recipient = genuine ? { deployment: { observations: true, current: () => true } }
      : { offline: { modelUrl: model.url, modelToken: model.token, observations: observe } };
    ({ server, owner } = await startFixtureWorkbench({ root, db, port: await freePort(), ...recipient }));
    const ok = async (path, body) => { const reply = await owner(path, body); assert.equal(reply.status, 200, reply.body?.error); return reply.body; };
    const project = await ok("/api/v1/messaging/projects", { action: "register", path: workspace });
    await ok("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: project.root });
    for (const [id, body] of [[revision, visible], [withheld, hidden]]) {
      await ok("/api/v1/knowledge/records", { action: "submit", enrollment, item: id, id, predecessor: null, body });
    }
    const initial = await ok(viewPath);
    assert.equal(initial.profile, null); assert.equal(initial.collection, null); assert.equal(initial.observations, observe);
    const trust = { action: "trust", launchProfile: initial.launchProfile, epoch: null };
    assert.equal((await owner(control, trust, false)).status, 401);
    await ok(control, trust);
    await ok(control, { action: "collection", enrollment, collection: null, name: "Generated selection", includeNew: false });
    const before = await ok(viewPath);
    assert.deepEqual(before.collection.classified, []);
    await ok(control, { action: "classify", enrollment, collection: before.collection.id, items: [revision], share: true });
    const selected = await ok(viewPath);
    assert.deepEqual(selected.collection.classified, [revision]); assert.equal(selected.collection.includeNew, false);
    const prompt = genuine
      ? `Search once for '${query}', read the returned revision once, then call memory_propose once with that revision and digest, start ${cited.start} and end ${cited.end}. Finally reply with only the candidate id from the memory_propose result.`
      : "Find the generated fixture and return its complete quote.";
    const result = await ok(control, { action: "run", enrollment, collection: selected.collection.id, epoch: selected.epoch,
      prompt, ...(observe && { observe: true }) });
    // Debits, audit and the owner page establish the read and the observation. The genuine model's answer must
    // repeat the candidate id from the receipt it was given, which shows the receipt reached it.
    if (!genuine) assert.equal(result.answer, visible);
    if (genuine) unit = db.prepare("SELECT unit FROM knowledge_read_units").all().map(r => r.unit).find(Boolean);
    else { assert.equal(phase, observe ? 5 : 4); assert.equal(model.failure(), undefined); }
    const after = await ok(viewPath);
    assert.deepEqual(after.units, []); assert.equal(after.active, null);
    assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(unit).revoked, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit).n, 2);
    const audit = new AuditLog(db).recent().reverse().filter(r => r.outcome === "admitted");
    assert.deepEqual(audit.map(r => [r.action, r.subject]), [["search", unit], ["read", unit]]);
    if (observe) {
      // The tool result is the engine receipt. The owner sees the same candidate with its excerpt read from the revision.
      const page = await ok("/api/v1/knowledge/candidates?enrollment=" + enrollment);
      if (genuine) {
        assert.equal(receipt, undefined);
        assert.ok(page.rows[0]?.id && result.answer.includes(page.rows[0].id), "the model repeated the receipt's candidate id");
        receipt = { authorizedEnrollment: enrollment, candidate: { id: page.rows[0].id, kind: "observation", status: "candidate", verification: "unverified" } };
      }
      assert.deepEqual(receipt, { authorizedEnrollment: enrollment, candidate: { id: receipt.candidate.id, kind: "observation", status: "candidate", verification: "unverified" } });
      assert.deepEqual(page.rows.map(r => [r.id, r.author, r.revision, r.start, r.end, r.excerpt, r.status, r.current]),
        [[receipt.candidate.id, unit, revision, cited.start, cited.end, query, "candidate", true]]);
      assert.equal(page.next, null);
      const proposals = new AuditLog(db).recent().filter(r => r.action === "propose");
      assert.deepEqual(proposals.map(r => [r.subject, r.outcome, r.reason]), [[unit, "candidate", receipt.candidate.id]]);
      assert.ok(!JSON.stringify(proposals).includes(query), "content-free proposal audit");
    } else assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_candidates").get().n, 0);
    assert.ok(!(await readdir(localTemp)).some(name => name.startsWith("ac-workbench-claude-")), "unconfirmed native task cleanup");
    await ok(control, { action: "withdraw-trust", launchProfile: initial.launchProfile, epoch: selected.epoch });
    assert.equal((await ok(viewPath)).profile, null);
  } finally {
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await model?.close(); db.close();
  }
}

// No argument or `observe` use a scripted loopback model. `--run-subscription-observe` sends one generated task to the
// owner's dedicated first-party subscription and must be requested explicitly.
const mode = process.argv[2];
const genuine = mode === "--run-subscription-observe";
const observe = genuine || mode === "observe";
if (process.platform !== "win32" || process.argv.length > 3 || (mode !== undefined && !observe))
  throw Error("Run this fixture on Windows with no argument, `observe` or `--run-subscription-observe`.");
const localAppData = process.env.LOCALAPPDATA;
const temp = await realpath(tmpdir()), isolated = await mkdtemp(join(temp, "ac-workbench-offline-"));
let safeToRemove = true;
try {
  process.env.TEMP = isolated;
  process.env.TMP = isolated;
  const root = await mkdtemp(join(await realpath(tmpdir()), "ac-workbench-test-"));
  Object.assign(process.env, fixtureHomes(root));
  // The dedicated subscription sign-in lives under the real local app data. The engine's own data stays in the fixture.
  if (genuine) process.env.LOCALAPPDATA = localAppData;
  await checkStartup(join(root, "default"), false);
  await checkStartup(join(root, "enabled"), true);
  safeToRemove = false;
  await checkTask(root, isolated, observe, genuine);
  safeToRemove = true;
} finally {
  // A failed assertion after the launcher confirmed teardown can release the fixture.
  // If any native workspace remains, retain it for inspection.
  if (!safeToRemove) safeToRemove = !(await readdir(isolated)).some(name => name.startsWith("ac-workbench-claude-"));
  if (safeToRemove && await realpath(isolated) === isolated && dirname(isolated) === temp && basename(isolated).startsWith("ac-workbench-offline-")) {
    await rm(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } else console.error("Retained generated fixture directory under TEMP:", basename(isolated));
}
console.log(JSON.stringify({ defaultAvailable: false, flaggedAvailable: true, unauthenticatedStatus: 401,
  generatedRecords: 2, sharedSearchMatches: 1, exactSharedQuote: !genuine, admittedOperations: ["search", "read"],
  debits: 2, activeUnitsAfterReturn: 0, grantRevoked: true, trustWithdrawn: true, scratchRemoved: true,
  provider: genuine ? "first-party personal subscription" : "generated loopback",
  ...(observe && { observation: { receipt: "candidate", receiptDelivery: genuine ? "candidate id repeated by the model" : "tool result recorded by the scripted model",
    ownerVisible: true, contentFreeAudit: true } }) }));
