import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { appBearer } from "../../app/engine.mjs";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { ClaudeMemoryAdmission } from "../../src/knowledge/claude-admission.ts";
import { observePeer, samePeerLifetime } from "../../src/knowledge/claude-peer.ts";
import { nativeReadTools } from "../../src/knowledge/claude-read-launch.ts";
import { ClaudeReadPilot, registerClaudeMemoryReads } from "../../src/knowledge/claude-read-pilot.ts";
import { CLAUDE_READ_BOOTSTRAP, ClaudeTaskProtocolRefusal, createLoopbackClaudeTaskLauncher, createSubscriptionFixtureTaskLauncher, GENERATED_OWNER_READ,
  NATIVE_TASK_DEADLINE_MS, NativeTaskDeadline } from "../../src/knowledge/claude-task-launcher.ts";
import { SmokeRefusal } from "../../src/knowledge/claude-subscription.ts";
import { ClaudeTaskReads } from "../../src/knowledge/task-reads.ts";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { AgentAccess } from "../../src/messaging/access.ts";
import { ensureAgentKey } from "../../src/messaging/agent-key.ts";
import { AgentTools } from "../../src/messaging/agent-tools.ts";
import { AuditLog } from "../../src/messaging/audit.ts";
import { BindLimiter, Grants } from "../../src/messaging/grants.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { Messenger } from "../../src/messaging/messenger.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { Requests } from "../../src/requests.ts";
import { startServer } from "../../src/server.ts";
import { freePort } from "../../test/workbench-client.ts";
import { runOwnerTask } from "./owner-task-cleanup.mjs";
import { startScriptedModel } from "./scripted-model.mjs";

const control = "/api/v1/knowledge/claude-task";
const hash = value => createHash("sha256").update(value).digest("hex");
const query = "generated measurement";
const record = label => ({ enrollment: randomUUID(), revision: randomUUID(), quote: query + " " + label + " " + randomUUID() });
const text = value => [{ type: "text", text: value }];

function script(state, request, a, b, activeUnits) {
  const payload = JSON.stringify(request);
  for (const privateValue of [b.enrollment, b.revision, hash(b.quote), b.quote]) assert.ok(!payload.includes(privateValue), "Withheld B data in model input.");
  assert.deepEqual(request.tools.map(t => t.name).sort(), [...nativeReadTools].sort());
  const step = state.turn++;
  if (step === 0) {
    assert.ok(payload.includes(CLAUDE_READ_BOOTSTRAP));
    for (const value of [state.prompt, a.enrollment, a.revision, a.quote, hash(a.quote)]) assert.ok(!payload.includes(value));
    assert.equal(activeUnits.length, 0, "The neutral bootstrap must precede the durable read grant.");
    return text("READY");
  }
  assert.ok(payload.includes(state.prompt));
  const [search, read] = nativeReadTools;
  const use = (name, input) => [{ type: "tool_use", id: state.ids[step - 1], name, input }];
  if (step === 1) {
    assert.equal(activeUnits.length, 1);
    state.unit = activeUnits[0].unit;
    return use(search, { query });
  }
  const lastUser = request.messages.filter(m => m.role === "user").at(-1);
  const result = lastUser.content.find(b => b.type === "tool_result" && b.tool_use_id === state.ids[step - 2]);
  assert.ok(result, "Missing native result for the scripted tool use.");
  const value = typeof result.content === "string" ? result.content : result.content[0].text;
  const handle = { revision: a.revision, digest: hash(a.quote) };
  if (step === 2) {
    assert.ok(!result.is_error);
    const found = JSON.parse(value);
    assert.deepEqual(found, { authorizedEnrollment: a.enrollment, matches: [handle] });
    state.handle = found.matches[0];
    return use(read, state.handle);
  }
  if (step === 3) {
    if (state.boundary) {
      assert.equal(JSON.parse(value), null, "The source read returned content after the boundary.");
      state.deniedRead = true;
      return text("Source unavailable.");
    }
    assert.ok(!result.is_error);
    const found = JSON.parse(value);
    assert.equal(found.authorizedEnrollment, a.enrollment);
    assert.equal(found.source.revision, handle.revision);
    assert.equal(found.source.digest, handle.digest);
    assert.equal(found.source.quote, a.quote);
    state.positiveRead = true;
    if (state.race) return use(read, state.handle);
  } else {
    assert.equal(step, 4);
    assert.ok(state.race && state.revoked);
    assert.equal(JSON.parse(value), null, "In-flight revoked read disclosed a value.");
    state.deniedRead = true;
  }
  // A cancelled owner response must suppress even a quote the model received legitimately earlier.
  return text(a.quote);
}

export async function trial(root, dataDir, setStopped, subscription = false, boundary = null) {
  const db = openDb(join(dataDir, "fixture.sqlite"));
  const a = record("amber"), b = record("violet");
  const capacity = { callsPerMinute: 2, items: 2, bytes: 4096 };
  const store = new ClaudeTaskReads(db, subscription || boundary ? { unit: capacity, project: capacity } : undefined);
  const nativeLimit = NATIVE_TASK_DEADLINE_MS[subscription ? "subscription" : "loopback"];
  const access = new AgentAccess(db);
  const effectScope = new AsyncLocalStorage();
  let state, model, server, pilot, post, preflightRefusal;
  let fixtureStage = "setup", launchStage = "not-started", ownerStatus, protocol;
  // Mark the shipping tool's effect check without substituting a grant, principal or OS identity.
  class ObservedAdmission extends ClaudeMemoryAdmission {
    async atEffect(call, ...callbacks) {
      const op = Object.hasOwn(call.args, "revision") ? "read" : "search";
      const result = await effectScope.run(op, () => super.atEffect(call, ...callbacks));
      if (boundary && op === "search") {
        assert.deepEqual(call.args, { query });
        assert.deepEqual(result, { authorizedEnrollment: a.enrollment, matches: [{ revision: a.revision, digest: hash(a.quote) }] });
        state.searched = true;
      } else if (boundary && op === "read") {
        assert.deepEqual(call.args, { revision: a.revision, digest: hash(a.quote) });
        assert.equal(result, null);
        state.nullResult = true;
      }
      return result;
    }
    end(unit) {
      super.end(unit);
      if (state?.unit === unit) state.ended?.resolve();
    }
  }
  const admission = new ObservedAdmission(access, { async observePeer(...args) {
    const peer = await observePeer(...args);
    assert.equal(peer.depth, 1);
    if (!state.peer) state.peer = peer;
    assert.ok(samePeerLifetime(state.peer, peer), "Task relay lifetime changed.");
    const operation = effectScope.getStore();
    if (operation) state.effects.push(operation);
    if ((subscription || boundary) && operation && !state.unit) state.unit = store.view().units[0]?.unit;
    const born = Number(BigInt(peer.harnessStart) / 10000n - 11644473600000n);
    if (boundary === "expiry" && operation === "search") {
      // Each active tool stays below the pinned profile's 30s progress-event boundary.
      await delay(Math.max(0, born + nativeLimit - 22000 - Date.now()));
    }
    if (operation === "read" && ((state.race && state.positiveRead) || boundary) && !state.revoked) {
      // The call passed grant dispatch and finished its real socket lookup. Hold only the return
      // from this lookup until the owner has revoked the task; the shipping code checks again.
      state.debitsBeforeStop = db.prepare("SELECT * FROM knowledge_read_debits WHERE unit=? ORDER BY rowid").all(state.unit);
      assert.equal(state.debitsBeforeStop.length, boundary ? 1 : 2);
      if (boundary === "expiry") {
        assert.ok(Date.now() < born + nativeLimit && state.searched, "Source read did not start before the native deadline.");
        state.ended = Promise.withResolvers();
        assert.ok(await Promise.race([state.ended.promise.then(() => true), delay(55000, false, { ref: false })]), "Native deadline did not close admission.");
        state.elapsedMs = Date.now() - born;
        assert.ok(state.elapsedMs >= nativeLimit - 16 && !state.ownerSignal.aborted, "Unexpected early or owner-driven cancellation.");
        // The earlier native deadline closes admission while the 15-minute owner grant still exists.
        assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(state.unit).revoked, 0);
      } else {
        await post(control, { action: "stop", unit: state.unit });
        assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(state.unit).revoked, 1);
      }
      const live = await lookUpStartTimesAsync([peer.harnessPid, peer.relayPid]);
      assert.equal(live?.get(peer.harnessPid)?.start, peer.harnessStart, "Harness changed during withdrawal.");
      assert.equal(live?.get(peer.relayPid)?.start, peer.relayStart, "Relay changed during withdrawal.");
      assert.ok(!args[0].destroyed, "Revocation check lost the held tool socket.");
      state.revoked = true;
    }
    return peer;
  } });
  try {
    if (!subscription) model = await startScriptedModel(false, false, undefined, undefined, async request => {
      const answer = script(state, request, a, b, store.view().units);
      // After receiving the null result, let the offline model outlast the 8s native drain.
      if (boundary === "expiry" && state.deniedRead) await delay(11000, undefined, { ref: false });
      return answer;
    });
    const profile = hash("synthetic native owner task / " + (subscription ? "dedicated-personal-subscription" : model.url));
    const host = { root, dataDir, profile, admission, checkpoint: stage => { launchStage = stage; } };
    const launch = subscription ? createSubscriptionFixtureTaskLauncher(host) :
      createLoopbackClaudeTaskLauncher({ ...host, modelUrl: model.url, modelToken: model.token, stageExpiryTrial: boundary === "expiry" });
    pilot = new ClaudeReadPilot(db, store, profile, async task => {
      state.ownerSignal = task.signal;
      try { return await launch(task); } catch (err) {
        if (err instanceof SmokeRefusal) preflightRefusal = err;
        if (err instanceof NativeTaskDeadline) {
          state.nativeDeadline = true;
          state.forcedDrain = err.forcedDrain;
        }
        if (err instanceof ClaudeTaskProtocolRefusal) protocol = { phase: err.phase, reason: err.reason, category: err.category };
        throw err;
      }
    });
    const tools = new AgentTools(), integrations = new Integrations(), projects = new Projects(db);
    registerClaudeMemoryReads(tools, admission, store);
    const port = await freePort(), workbenchKey = randomBytes(24).toString("hex"), instance = randomBytes(16).toString("hex");
    const key = ensureAgentKey(dataDir);
    server = startServer({
      db, dataDir, port, instance, workbenchKey, webDir: join(root, "web"), engine: new Engine(db, []), requests: new Requests(),
      integrations, claudeReadPilot: pilot, messaging: { agentKey: () => key, tools, projects, access, grants: new Grants(),
        bindLimiter: new BindLimiter(), memoryIntegration: admission.integration(), messenger: new Messenger(db, integrations, { projects, access }) },
    });
    if (boundary) server.prependListener("request", (req, res) => {
      if (req.method !== "POST" || req.url !== "/api/v1/agent/tools/memory_get_source") return;
      const end = res.end;
      res.end = function (body, ...args) {
        // Observe the completed HTTP reply on the real relay connection; keep only the exact-null verdict.
        const nullReply = this.statusCode === 200 && body === '{"result":null}';
        this.once("finish", () => state.sourceReplies.push(nullReply));
        return end.call(this, body, ...args);
      };
    });
    await once(server, "listening");
    const base = "http://127.0.0.1:" + port;
    const headers = { "content-type": "application/json", origin: base, authorization: "Bearer " + appBearer(workbenchKey, { instance, pid: process.pid }) };
    const owner = async (path, body) => {
      const response = await fetch(base + path, { headers, method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: AbortSignal.timeout(subscription || boundary === "expiry" ? 150000 : 90000) });
      return { status: response.status, body: await response.json() };
    };
    post = async (path, body) => { const response = await owner(path, body); assert.equal(response.status, 200); return response.body; };
    await post(control, { action: "trust", launchProfile: profile, epoch: null });
    for (const [name, source] of [["B", b], ["A", a]]) {
      const path = join(root, "project-" + name);
      await mkdir(path);
      const project = await post("/api/v1/messaging/projects", { action: "register", path });
      await post("/api/v1/knowledge/enrollment", { action: "enroll", id: source.enrollment, root: project.root });
      await post("/api/v1/knowledge/records", { action: "submit", enrollment: source.enrollment, item: source.revision, id: source.revision,
        predecessor: null, body: source.quote });
      await post(control, { action: "collection", enrollment: source.enrollment, collection: null, name: "Synthetic fixture " + name, includeNew: false });
      const before = await post(control + "?enrollment=" + source.enrollment);
      await post(control, { action: "classify", enrollment: source.enrollment, collection: before.collection.id, items: [source.revision], share: true });
      if (name === "B") await post("/api/v1/knowledge/enrollment", { action: "withdraw", id: source.enrollment });
    }
    const view = () => post(control + "?enrollment=" + a.enrollment);
    assert.equal(db.prepare("SELECT body FROM knowledge_revisions WHERE enrollment=? AND id=?").get(b.enrollment, b.revision).body, b.quote);
    const configured = await view(), reports = [];
    let previous;
    for (const race of subscription || boundary ? [false] : [false, true]) {
      state = { race, boundary, turn: 0, effects: [], sourceReplies: [], prompt: subscription || boundary ? GENERATED_OWNER_READ : "Complete generated task " + randomUUID(),
        ids: Array.from({ length: 3 }, () => "toolu_fixture_" + randomUUID().replaceAll("-", "")) };
      fixtureStage = "owner-http";
      const reply = await runOwnerTask(root, setStopped, async () => {
        const reply = await owner(control,
          { action: "run", enrollment: a.enrollment, collection: configured.collection.id, epoch: configured.epoch, prompt: state.prompt });
        ownerStatus = reply.status;
        fixtureStage = "task-cleanup";
        return reply;
      });
      if (preflightRefusal) {
        fixtureStage = "preflight-refusal";
        throw preflightRefusal;
      }
      fixtureStage = "peer";
      assert.ok(state.peer, `No native peer after ${state.turn} model requests (HTTP ${reply.status}).`);
      const { harnessStart, relayStart } = state.peer;
      if (previous) {
        assert.notEqual(previous.sessionId, state.peer.sessionId);
        assert.notEqual(previous.harnessStart, harnessStart);
        assert.notEqual(previous.relayStart, relayStart);
      }
      previous = state.peer;
      if (!subscription) {
        assert.ok(!model.failure(), "Script did not complete: " + (model.failure() ?? ""));
        assert.ok(boundary ? state.deniedRead : state.positiveRead, JSON.stringify({ turn: state.turn, effects: state.effects, searched: state.searched,
          elapsedMs: state.elapsedMs, nativeDeadline: state.nativeDeadline, nullResult: state.nullResult }));
        assert.equal(state.turn, race ? 5 : 4);
      }
      fixtureStage = "effects";
      assert.deepEqual(state.effects, race ? ["search", "read", "read"] : ["search", "read"]);
      fixtureStage = "debits";
      const usage = db.prepare("SELECT * FROM knowledge_read_debits WHERE unit=? ORDER BY rowid").all(state.unit);
      assert.equal(usage.length, boundary ? 1 : 2);
      const audit = new AuditLog(db).recent(100).reverse();
      const taskAudit = audit.slice(audit.findIndex(row => row.action === "knowledge-grant" && row.subject === state.unit));
      fixtureStage = "owner-answer";
      const denial = ["read", null, "unavailable"];
      const expected = [["knowledge-grant", state.unit, "recorded"], ["search", state.unit, "admitted"]];
      if (!boundary) expected.push(["read", state.unit, "admitted"]);
      if (boundary === "expiry") expected.push(denial);
      expected.push(["knowledge-revoke", state.unit, "recorded"]);
      if (race || boundary === "stop") expected.push(denial);
      if (boundary) {
        assert.ok(state.revoked && state.searched && state.nullResult);
        assert.deepEqual(state.sourceReplies, [true]);
        assert.equal(!!state.nativeDeadline, boundary === "expiry");
        if (!subscription && boundary === "expiry") assert.equal(state.forcedDrain, true);
        assert.deepEqual(usage, state.debitsBeforeStop);
        assert.deepEqual(reply, { status: 409, body: { error: "Claude memory is unavailable. Refresh the task settings." } });
      } else if (race) {
        assert.ok(state.revoked && state.deniedRead);
        assert.deepEqual(usage, state.debitsBeforeStop);
        assert.deepEqual(reply, { status: 409, body: { error: "Claude memory is unavailable. Refresh the task settings." } });
      } else assert.deepEqual(reply, { status: 200, body: { answer: a.quote } });
      fixtureStage = "audit";
      assert.deepEqual(taskAudit.map(row => [row.action, row.subject, row.outcome]), expected);
      for (const row of taskAudit.filter(row => row.action === "search" || row.action === "read")) {
        assert.deepEqual(row.actor, { kind: "system", component: "knowledge-read" });
        assert.equal(row.reason, null);
      }
      for (const value of [a.quote, b.quote, state.prompt, query]) assert.ok(!JSON.stringify(audit).includes(value));
      fixtureStage = "closed-grants";
      const after = await view();
      assert.equal(after.active, null);
      assert.deepEqual(after.units, []);
      assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(state.unit).revoked, 1);
      reports.push({ race, ...(boundary && { boundary, nullSourceResult: state.nullResult }), ...(state.nativeDeadline && { nativeDeadlineMs: nativeLimit, observedAgeMs: state.elapsedMs, forcedDrain: state.forcedDrain }),
        ownerStatus: reply.status, ...(!subscription && { modelRequests: state.turn }), effectChecks: state.effects, debits: usage.length, audit: taskAudit.map(row => row.outcome) });
    }
    if (!subscription) assert.equal(model.requests.rejected + model.requests.unexpectedPath + model.requests.countTokens, 0);
    console.log(JSON.stringify({ generatedOnly: true, provider: subscription ? "dedicated personal subscription" : "scripted loopback",
      ...(!subscription && { withheldEnrollmentB: true }), selectedQuoteReturned: !boundary, activeUnitsAfterExit: 0, runs: reports }, null, 2));
  } catch (error) {
    if (subscription) console.error(JSON.stringify({ fixtureStage, launchStage, ownerStatus, peerObserved: Boolean(state?.peer),
      effectChecks: state?.effects.length ?? 0, protocol }));
    throw error;
  } finally {
    pilot?.close();
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await model?.close();
    db.close();
  }
}
