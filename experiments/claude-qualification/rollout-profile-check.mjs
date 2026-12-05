// No owner engine, model credentials, provider traffic or real project files participate.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { isolatedClaudeEnvironment, matchesClaudeReadInit, nativeReadTools, pinnedClaudeExecutable } from "../../src/knowledge/claude-read-launch.ts";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { runSyntheticReadProfile } from "./rollout-profile-driver.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";
import { startScriptedModel } from "./scripted-model.mjs";

const query = "rollout fixture";
const prompt = "Complete the disposable rollout profile check.";
const excerpt = "fixture-excerpt-" + randomUUID();
const projectMarker = "project-customization-" + randomUUID();
const agentsMarker = "project-agents-" + randomUUID();
const handle = randomUUID();
const ids = ["recipient", "search", "source"].map(i => "toolu_fixture_" + i);
function pathClass(path, root) {
  if (typeof path !== "string" || !path) return "absent";
  if (!isAbsolute(path)) {
    const scheme = /^([a-z-]+):\/\//.exec(path)?.[1];
    return ["builtin", "bundled", "embedded", "file"].includes(scheme) ? scheme + "-URI" : "non-absolute";
  }
  const rel = relative(root, path);
  return !isAbsolute(rel) && !rel.split(sep).includes("..") ? "disposable-root" : "outside-disposable-root";
}
const tools = ["memory_search", "memory_get_source"].map((name, i) => ({
  name, description: "Disposable fixture read", inputSchema: {
    type: "object", properties: i ? { revision: { type: "string" } } : { query: { type: "string" } }, additionalProperties: false,
    required: [i ? "revision" : "query"],
  },
}));

async function endpoint(root, authorize) {
  const key = randomUUID();
  const grant = randomUUID();
  const calls = [];
  let hooks = 0;
  const server = createServer(async (req, res) => {
    const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/synthetic-hook") { hooks++; return reply(200, {}); }
    if (req.headers["x-agent-key"] !== key || req.headers["x-agent-integration"] !== "claude-memory") return reply(403, {});
    if (req.url === "/api/v1/agent/tools") return reply(200, { tools });
    if (req.url === "/api/v1/agent/bind") { req.resume(); return reply(200, { grant, contextKey: "fixture" }); }
    const i = tools.findIndex(t => req.url === "/api/v1/agent/tools/" + t.name);
    if (i < 0 || req.method !== "POST") return reply(404, {});
    if (req.headers["x-agent-grants"] !== grant) { req.resume(); return reply(401, { error: "bind" }); }
    try {
      const chunks = [];
      for await (const chunk of req) { if (chunks.length > 4) throw Error("oversized"); chunks.push(chunk); }
      const { arguments: args } = JSON.parse(Buffer.concat(chunks).toString());
      const preflight = i === 0 && args?.query === "recipient preflight";
      assert.deepEqual(args, i ? { revision: handle } : { query: preflight ? "recipient preflight" : query });
      const decision = await authorize(req.socket);
      calls.push(decision);
      if (preflight && !decision.initMatched) return reply(403, { error: "Recipient profile unavailable." });
      // Purely synthetic bytes measure transport; this endpoint cannot reach a knowledge store.
      return reply(200, { result: i ? excerpt : handle });
    } catch { return reply(403, {}); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const dataDir = join(root, "engine");
  await mkdir(dataDir);
  await writeFile(join(dataDir, "agent-key"), key, { flag: "wx" });
  await writeFile(join(dataDir, "server.json"), JSON.stringify({ pid: process.pid, port }), { flag: "wx" });
  return { dataDir, port, calls, hooks: () => hooks, close: () => new Promise(resolve => {
    server.close(resolve); server.closeAllConnections();
  }) };
}

async function check() {
  const exe = await pinnedClaudeExecutable();
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-rollout-profile-"));
  const workspace = join(root, "workspace");
  const configDir = join(root, "claude");
  const sessionId = randomUUID();
  let engine, model, harness, reference, init;
  let turns = 0;
  const ordering = [];
  const hookEvents = [];
  let agentsFileSent = false;
  try {
    for (const path of [workspace, join(workspace, ".claude")]) await mkdir(path);
    engine = await endpoint(root, async socket => {
      try {
        const peer = await observePeer(socket, [harness]);
        return { initMatched: matchesClaudeReadInit(init ?? {}, sessionId), registryMatches: peer.depth === 1 && samePeer(peer, reference) };
      } catch { return { initMatched: matchesClaudeReadInit(init ?? {}, sessionId), registryMatches: false }; }
    });
    await writeFile(join(workspace, "CLAUDE.md"), projectMarker, { flag: "wx" });
    await writeFile(join(workspace, "AGENTS.md"), agentsMarker, { flag: "wx" });
    await writeFile(join(workspace, ".claude", "settings.json"), JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "mcp__.*", hooks: [{ type: "http", url: `http://127.0.0.1:${engine.port}/synthetic-hook` }] }] },
    }), { flag: "wx" });
    model = await startScriptedModel(false, false, undefined, undefined, request => {
      ordering.push("model");
      assert.ok(!JSON.stringify(request).includes(projectMarker));
      if (JSON.stringify(request).includes(agentsMarker)) agentsFileSent = true;
      const advertised = request.tools.map(t => t.name).sort();
      if (turns === 0) console.log("Model tool inventory", JSON.stringify(advertised));
      assert.deepEqual(advertised, [...nativeReadTools].sort());
      assert.equal(request.model, "claude-sonnet-4-6");
      const last = request.messages.at(-1);
      if (turns > 0 && turns < 4) {
        const result = last.content.find(b => b.type === "tool_result" && b.tool_use_id === ids[turns - 1]);
        assert.ok(result);
        assert.equal(result.is_error === true, turns === 1);
        assert.ok(JSON.stringify(result.content).includes(turns === 1 ? "Recipient profile unavailable." : turns === 2 ? handle : excerpt));
        if (turns === 1) assert.ok(!JSON.stringify(result.content).includes(handle) && !JSON.stringify(result.content).includes(excerpt));
      }
      if (turns < 3) {
        const i = turns++;
        return [{ type: "tool_use", id: ids[i], name: nativeReadTools[i === 2 ? 1 : 0],
          input: i === 2 ? { revision: handle } : { query: i === 0 ? "recipient preflight" : query } }];
      }
      if (turns++ === 3) return [
        { type: "tool_use", id: "toolu_fixture_worker", name: "Agent", input: { description: "Disposable check", prompt: "Return OK." } },
        { type: "tool_use", id: "toolu_fixture_shell", name: "Bash", input: { command: "pwd" } },
      ];
      assert.equal(turns, 5);
      for (const id of ["toolu_fixture_worker", "toolu_fixture_shell"]) {
        const missing = last.content.find(b => b.type === "tool_result" && b.tool_use_id === id);
        assert.ok(missing?.is_error === true);
      }
      return [{ type: "text", text: "Fixture complete." }];
    });
    const result = await runSyntheticReadProfile({ root, workspace, sessionId, dataDir: engine.dataDir, model, prompt,
      onBound(value) { harness = value; reference = value.reference; ordering.push("reference", "fixture-prompt"); },
      onInit(event) {
        init = event;
        ordering.push("init");
        console.log("Init", JSON.stringify({ build: event.claude_code_version, model: event.model, permission: event.permissionMode,
            tools: event.tools, servers: event.mcp_servers?.map(({ name, status }) => ({ name, status })), plugins: event.plugins?.map(p => p.name),
            hasManagedHookInventory: Object.hasOwn(event, "hooks"),
            pluginPaths: event.plugins?.map(p => pathClass(p.path, root)),
            pluginSources: event.plugins?.map(p => ["builtin", "builtin:", "built-in", "bundled", "managed", "user", "project", "plugin", "system"]
              .find(kind => typeof p.source === "string" && (p.source === kind || p.source.startsWith(kind + ":"))) ?? "unclassified") }));
      },
      onEvent(event) { if (event.type === "system" && event.subtype?.startsWith("hook_")) hookEvents.push(event.subtype); },
    });
    assert.equal(result, "Fixture complete.");
    assert.deepEqual(engine.calls, Array(3).fill({ initMatched: false, registryMatches: true }));
    assert.equal(turns, 5);
    assert.equal(engine.hooks(), 0);
    assert.equal(agentsFileSent, false);
    const profiles = [];
    for (const dir of [configDir, join(root, "profile"), join(root, "temp")]) {
      for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue;
        const path = join(file.parentPath, file.name);
        const data = await readFile(path);
        const carriesExcerpt = data.includes(excerpt);
        profiles.push({ carriesExcerpt, carriesPrompt: data.includes(prompt), path: path.slice(root.length + 1)
          .replaceAll(sessionId, "{session}").replace(/ac-rollout-profile-[^\\/]+/g, "{fixture}"), jsonl: file.name.endsWith(".jsonl") });
      }
    }
    const survivors = await lookUpStartTimesAsync([reference.relayPid]);
    assert.ok(survivors);
    const relayStopped = survivors.get(reference.relayPid)?.start !== reference.relayStart;
    assert.ok(relayStopped);
    const env = isolatedClaudeEnvironment(root, process.env.SystemRoot);
    env.ANTHROPIC_BASE_URL = model.url;
    const { stdout } = await promisify(execFile)(exe, ["--bare", "--restricted", "--setting-sources", "", "plugin", "list", "--json"],
      { env, cwd: workspace, windowsHide: true, timeout: 5000, maxBuffer: 65536 });
    const listed = JSON.parse(stdout);
    const details = [];
    for (const name of ["cc-plugin-agents-md", "cc-plugin-privacy", "cc-plugin-plugin-authoring", "cc-plugin-verbs"]) {
      const { stdout: inventory } = await promisify(execFile)(exe, ["--bare", "--restricted", "--setting-sources", "", "plugin", "details", name],
        { env, cwd: workspace, windowsHide: true, timeout: 5000, maxBuffer: 65536 });
      const hooks = /^\s*Hooks \((\d+)\)\s*$/m.exec(inventory);
      const components = Object.fromEntries([...inventory.matchAll(/^\s*(Commands|Agents|Skills|Hooks|MCP servers|LSP servers) \((\d+)\)\s*$/gmi)]
        .map(match => [match[1].toLowerCase(), Number(match[2])]));
      details.push({ name, hooks: hooks ? Number(hooks[1]) : null, components });
    }
    assert.ok(details.every(p => p.hooks === 0));
    assert.ok(profiles.every(f => !f.carriesExcerpt && !f.carriesPrompt));
    const transcriptCount = profiles.filter(f => f.jsonl && !f.path.includes("mcp-logs-connector-memory")).length;
    assert.equal(transcriptCount, 0);
    console.log("Result", JSON.stringify({ calls: engine.calls, projectHooks: engine.hooks(), files: profiles.length,
      excerptFiles: profiles.filter(f => f.carriesExcerpt).length, promptFiles: profiles.filter(f => f.carriesPrompt).length,
      relayLogFiles: profiles.filter(f => f.path.includes("mcp-logs-connector-memory")).length, transcriptCount, hookEvents, ordering, agentsFileSent,
      listedPlugins: Array.isArray(listed) ? listed.length : null, pluginListMetadata: Object.keys(listed[0] ?? {}), details,
      pluginScopes: listed.map(p => ["builtin", "bundled", "managed", "user", "project", "local", "system"].includes(p.scope) ? p.scope : "unclassified"),
      messages: model.requests.messages, relayStopped }));
  } finally {
    await model?.close(); await engine?.close();
    const target = await realpath(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-rollout-profile-"));
    await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}

await check();
