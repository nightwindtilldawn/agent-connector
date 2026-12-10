// Disposable runs through the real private relay and Agent API. The default executable stays offline.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openDb } from "../../src/db.ts";
import { ClaudeMemoryAdmission } from "../../src/knowledge/claude-admission.ts";
import { observePeer, samePeerLifetime } from "../../src/knowledge/claude-peer.ts";
import { nativeReadTools, observeClaudeReadProfile, qualifiedClaudeExecutable } from "../../src/knowledge/claude-read-launch.ts";
import { registerClaudeMemoryReads } from "../../src/knowledge/claude-read-pilot.ts";
import { OwnerCuration } from "../../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { ClaudeTaskReads } from "../../src/knowledge/task-reads.ts";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { AgentAccess } from "../../src/messaging/access.ts";
import { handleAgentApi } from "../../src/messaging/agent-api.ts";
import { ensureAgentKey } from "../../src/messaging/agent-key.ts";
import { AgentTools } from "../../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../../src/messaging/grants.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { runSubscriptionSmokeRead, runSyntheticReadProfile } from "./rollout-profile-driver.mjs";
import { startScriptedModel } from "./scripted-model.mjs";

// Independent fixture authorization for a single generated source and disposable loopback recipient.
// The complete production recipient decision is outside these local profile measurements.
function syntheticCollection(db, store, workspace, modelUrl) {
  const genuine = modelUrl === "native-personal-subscription";
  if (!genuine) assert.match(modelUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  const project = new Projects(db).register(workspace);
  assert.ok(project.ok);
  const profile = createHash("sha256").update("synthetic-qualification:" + modelUrl).digest("hex");
  const enrollment = randomUUID(), audience = randomUUID(), revision = randomUUID(), unit = randomUUID();
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: project.root });
  const quote = "disposable fixture " + randomUUID();
  new OwnerCuration(db, owner).change({ action: "submit", enrollment, id: revision, item: revision, predecessor: null, body: quote });
  const { epoch } = store.setTrust(profile, null);
  const initial = store.configure(enrollment, { name: "Disposable native check", audience, includeNew: false }, null);
  const { collection } = store.classify(enrollment, initial.collection.id, [revision], true);
  return { quote, revision, digest: createHash("sha256").update(quote).digest("hex"),
    grant: { unit, enrollment, audience, profile, epoch, collection: collection.id, operations: ["search", "read"] } };
}

async function trial(authorizeFixture, omitVerbs = false, genuine = false) {
  const subscriptionFlags = !genuine && process.argv.includes("--subscription-profile");
  const projectCanary = "local-instructions-" + randomUUID();
  const profileCanary = "user-instructions-" + randomUUID();
  const taskPrompt = "Run the two disposable read checks " + randomUUID();
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-rollout-profile-"));
  const workspace = join(root, "workspace");
  const dataDir = join(root, "engine");
  const db = openDb(":memory:");
  let server, model, bound, init, stopped = false, registered = false;
  try {
    await mkdir(dataDir);
    await mkdir(workspace);
    if (subscriptionFlags) await writeFile(join(workspace, authorizeFixture ? "CLAUDE.md" : "AGENTS.md"), projectCanary);
    const access = new AgentAccess(db);
    const admission = new ClaudeMemoryAdmission(access);
    const grants = new Grants();
    const tools = new AgentTools();
    const smokeCapacity = { callsPerMinute: 2, items: 2, bytes: 4096 };
    const store = new ClaudeTaskReads(db, genuine ? { unit: smokeCapacity, project: smokeCapacity } : undefined);
    registerClaudeMemoryReads(tools, admission, store);
    const key = ensureAgentKey(dataDir);
    const requests = [];
    let hookDeliveries = 0;
    const observedCalls = [];
    const deps = {
      integrations: new Integrations(), memoryIntegration: admission.integration(), grants, access,
      bindLimiter: new BindLimiter(), projects: new Projects(db), tools, agentKey: () => key,
      async readBody(req) {
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) throw Error("Oversized fixture request.");
          chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      },
      json(res, status, body) {
        requests.push({ path: res.req.url, status });
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      },
    };
    // Expose only the production agent handler. Starting the full workbench would poll personal session registries.
    server = createServer(async (req, res) => {
      try {
        if (req.url === "/fixture-hook") {
          hookDeliveries++;
          res.writeHead(200, { "content-type": "application/json" }).end("{}");
          return;
        }
        assert.ok(req.url.startsWith("/api/v1/agent/"));
        if (req.method === "POST" && req.url.startsWith("/api/v1/agent/tools/")) {
          const peer = await observePeer(req.socket, [bound], false);
          assert.ok(peer.depth === 1 && samePeerLifetime(bound.reference, peer));
          observedCalls.push(req.url);
        }
        assert.ok(await handleAgentApi(req, res, req.url, req.method, deps));
      } catch {
        res.writeHead(500).end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const hookSettings = JSON.stringify({ hooks: { PostToolUse: [{
      matcher: "mcp__.*", hooks: [{ type: "http", url: `http://127.0.0.1:${server.address().port}/fixture-hook` }],
    }] } });
    if (subscriptionFlags) {
      await mkdir(join(workspace, ".claude"));
      await writeFile(join(workspace, ".claude", "settings.json"), hookSettings);
    }
    await writeFile(join(dataDir, "server.json"), JSON.stringify({ pid: process.pid, port: server.address().port }), { flag: "wx" });

    let turn = 0, fixture;
    const ids = ["toolu_private_search", "toolu_private_source"];
    const inputs = [{ query: "disposable fixture" }, { revision: randomUUID(), digest: "a".repeat(64) }];
    let modelInputBytes = 0;
    if (!genuine) model = await startScriptedModel(false, false, undefined, undefined, (request) => {
      const payload = JSON.stringify(request);
      assert.ok(!payload.includes(projectCanary) && !payload.includes(profileCanary), "Unexpected source in the model context");
      modelInputBytes += Buffer.byteLength(payload);
      assert.deepEqual(request.tools.map(t => t.name).sort(), [...nativeReadTools].sort());
      if (turn > 0) {
        const result = request.messages.at(-1).content.find(b => b.type === "tool_result" && b.tool_use_id === ids[turn - 1]);
        assert.ok(result);
        if (fixture && !omitVerbs) {
          assert.ok(!result.is_error);
          const raw = typeof result.content === "string" ? result.content : result.content[0].text;
          const value = JSON.parse(raw);
          assert.equal(value.authorizedEnrollment, fixture.grant.enrollment);
          if (turn === 1) {
            assert.deepEqual(value.matches, [{ revision: fixture.revision, digest: fixture.digest }]);
            assert.ok(!raw.includes(fixture.quote));
            inputs[1] = value.matches[0];
          } else {
            assert.equal(value.source.revision, fixture.revision);
            assert.equal(value.source.digest, fixture.digest);
            assert.equal(value.source.quote, fixture.quote);
          }
        } else {
          const denial = JSON.stringify(result.content);
          assert.ok(result.is_error && denial.includes("Memory session unavailable."));
          if (fixture) assert.ok(!denial.includes(fixture.revision) && !denial.includes(fixture.quote));
        }
      }
      if (turn === ids.length) { turn++; return [{ type: "text", text: "Fixture complete." }]; }
      const i = turn++;
      return [{ type: "tool_use", id: ids[i], name: nativeReadTools[i], input: inputs[i] }];
    });
    if (authorizeFixture) fixture = syntheticCollection(db, store, workspace, genuine ? "native-personal-subscription" : model.url);
    const count = table => db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n;
    const unusedState = ["knowledge_enrollments", "knowledge_revisions", "knowledge_read_units", "knowledge_read_debits", "audit_log"]
      .map(table => [table, count(table)]);
    const sessionId = randomUUID();
    const profile = observeClaudeReadProfile(sessionId, (await qualifiedClaudeExecutable()).build.version);
    const launchedAt = Date.now(), expiresAt = launchedAt + (genuine ? 120_000 : 60_000);
    function registerFixture() {
      const live = () => bound.live() && profile.matches();
      admission.register({ ...fixture.grant, configDir: bound.configDir, reference: bound.reference, live, launchedAt, expiresAt });
      registered = true;
      store.grant({ ...fixture.grant, launchedAt, expiresAt });
    }
    const launch = genuine ? runSubscriptionSmokeRead : runSyntheticReadProfile;
    const answer = await launch({
      subscriptionFlags, omitVerbs,
      prepareSyntheticConfig: async configDir => {
        await writeFile(join(configDir, "CLAUDE.md"), profileCanary);
        await writeFile(join(configDir, "settings.json"), hookSettings);
      },
      root, workspace, sessionId, dataDir, model, prompt: taskPrompt,
      onBound(value) {
        assert.ok(value.live());
        bound = value;
      },
      onInit(event) {
        assert.ok(bound);
        assert.ok(Array.isArray(event.plugins) && event.plugins.length > 0);
        init = { build: event.claude_code_version, plugins: event.plugins.length, hookInventory: Object.hasOwn(event, "hooks") };
      },
      onEvent(event) {
        profile.observe(event);
        if (genuine && event.type === "system" && !(event.subtype === "ui_invalidate" && !init) && !profile.matches())
          throw Error("Native capability or retry event ended the smoke run.");
        if (fixture && profile.matches() && event.type === "system" && event.subtype === "init") registerFixture();
      },
      onStopped() {
        stopped = true;
        if (registered) {
          admission.end(fixture.grant.unit);
          store.revoke(fixture.grant.unit);
        }
      },
    });
    if (genuine) {
      if (answer.trim() !== fixture.quote) throw Error("Missing proof of generated source retrieval.");
    } else {
      assert.equal(answer, "Fixture complete.");
      assert.equal(turn, 3);
    }
    assert.ok(init && stopped && !bound.live());
    const paths = ["memory_search", "memory_get_source"].map(n => "/api/v1/agent/tools/" + n);
    assert.ok(requests.some(r => r.path === "/api/v1/agent/tools" && r.status === 200));
    const effects = requests.filter(r => r.path !== "/api/v1/agent/tools");
    if (fixture && !omitVerbs) {
      assert.deepEqual(observedCalls, [paths[0], ...paths]);
      assert.deepEqual(effects, [{ path: paths[0], status: 401 }, { path: "/api/v1/agent/bind", status: 200 },
        ...paths.map(path => ({ path, status: 200 }))]);
      assert.equal(db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(fixture.grant.unit).revoked, 1);
      assert.equal(count("knowledge_read_debits"), 2);
      assert.equal(store.view().units.length, 0);
    } else {
      assert.deepEqual(observedCalls, paths);
      assert.deepEqual(effects, paths.flatMap(path => [{ path, status: 401 }, { path: "/api/v1/agent/bind", status: 403 }]));
      assert.equal(grants.size, 0);
      for (const [table, rows] of unusedState) assert.equal(count(table), rows, table);
      if (!fixture) assert.ok(unusedState.every(([, rows]) => rows === 0));
    }
    if (subscriptionFlags) {
      assert.equal(hookDeliveries, 0, "Unlisted hook received a request");
      for (const name of ["claude", "profile", "temp"]) {
        const dir = join(root, name);
        for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const bytes = await readFile(join(entry.parentPath, entry.name));
          assert.ok(!bytes.includes(taskPrompt) && !(fixture && bytes.includes(fixture.quote)), "Task content persisted after exit");
        }
      }
    }
    if (genuine) return { provider: "first-party personal subscription", nativeInitMatched: true, generatedQuoteReturned: true,
      readDebits: count("knowledge_read_debits"), activeUnitsAfterExit: store.view().units.length };
    console.log(JSON.stringify({ subscriptionFlags, modelInputBytes, arm: omitVerbs ? "changed-builtin" : fixture ? "synthetic-loopback" : "unqualified", init, matchedDirectRelayCalls: observedCalls.length, requests,
      remainingReadUnits: store.view().units.length, readDebits: count("knowledge_read_debits"), auditRows: count("audit_log") }));
  } finally {
    await model?.close();
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    db.close();
    if (bound) {
      const { harnessPid, harnessStart, relayPid, relayStart } = bound.reference;
      const live = await lookUpStartTimesAsync([harnessPid, relayPid]);
      assert.ok(live && live.get(harnessPid)?.start !== harnessStart && live.get(relayPid)?.start !== relayStart, "Fixture processes must stop before cleanup.");
    }
    const target = await realpath(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-rollout-profile-"));
    await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}

/** Called only by subscription-smoke.mjs after its explicit opt-in. */
export const runGeneratedSubscriptionSmoke = () => trial(true, false, true);

if (import.meta.main) {
  await trial(false);
  await trial(true);
  await trial(true, true);
}
