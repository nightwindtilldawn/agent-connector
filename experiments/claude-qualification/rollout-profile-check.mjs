// No owner engine, model credentials, provider traffic or real project files participate.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { isolatedClaudeEnvironment, nativeReadTools, observeClaudeReadProfile, qualifiedClaudeExecutable } from "../../src/knowledge/claude-read-launch.ts";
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
const ids = ["search", "source"].map(i => "toolu_fixture_" + i);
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
      assert.deepEqual(args, i ? { revision: handle } : { query });
      const decision = await authorize(req.socket);
      calls.push(decision);
      if (!decision.initMatched || !decision.registryMatches) return reply(403, { error: "Recipient profile unavailable." });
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
  const { exe, build } = await qualifiedClaudeExecutable();
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-rollout-profile-"));
  const workspace = join(root, "workspace");
  const configDir = join(root, "claude");
  const sessionId = randomUUID();
  const profile = observeClaudeReadProfile(sessionId, build.version);
  let engine, model, harness, reference;
  let turns = 0;
  const ordering = [];
  const hookEvents = [];
  let agentsFileSent = false;
  try {
    const mode = process.argv[2] ?? "baseline";
    assert.ok(["baseline", "agents-only", "without-builtin-verbs"].includes(mode));
    const omitVerbs = mode === "without-builtin-verbs";
    for (const path of [workspace, join(workspace, ".claude")]) await mkdir(path);
    engine = await endpoint(root, async socket => {
      try {
        const peer = await observePeer(socket, [harness]);
        return { initMatched: profile.matches(), registryMatches: peer.depth === 1 && samePeer(peer, reference) };
      } catch { return { initMatched: profile.matches(), registryMatches: false }; }
    });
    if (mode === "baseline") await writeFile(join(workspace, "CLAUDE.md"), projectMarker, { flag: "wx" });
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
      if (turns > 0 && turns < 3) {
        const result = last.content.find(b => b.type === "tool_result" && b.tool_use_id === ids[turns - 1]);
        assert.ok(result);
        if (omitVerbs) {
          assert.equal(result.is_error, true);
          const value = JSON.stringify(result.content);
          assert.ok(value.includes("Recipient profile unavailable.") && !value.includes(handle) && !value.includes(excerpt));
          turns++;
          return [{ type: "text", text: "Fixture complete." }];
        }
        assert.ok(!result.is_error);
        assert.ok(JSON.stringify(result.content).includes(turns === 1 ? handle : excerpt));
      }
      if (turns < 2) {
        const i = turns++;
        return [{ type: "tool_use", id: ids[i], name: nativeReadTools[i], input: i === 1 ? { revision: handle } : { query } }];
      }
      if (turns++ === 2) return [
        { type: "tool_use", id: "toolu_fixture_worker", name: "Agent", input: { description: "Disposable check", prompt: "Return OK." } },
        { type: "tool_use", id: "toolu_fixture_shell", name: "Bash", input: { command: "pwd" } },
        { type: "tool_use", id: "toolu_fixture_skill", name: "Skill", input: { skill: "plugin-authoring" } },
      ];
      assert.equal(turns, 4);
      for (const id of ["toolu_fixture_worker", "toolu_fixture_shell", "toolu_fixture_skill"]) {
        const missing = last.content.find(b => b.type === "tool_result" && b.tool_use_id === id);
        assert.ok(missing?.is_error === true);
      }
      return [{ type: "text", text: "Fixture complete." }];
    });
    const result = await runSyntheticReadProfile({ root, workspace, sessionId, dataDir: engine.dataDir, model, prompt, omitVerbs,
      onBound(value) { harness = value; reference = value.reference; ordering.push("reference", "fixture-prompt"); },
      onInit(event) {
        assert.equal(event.plugins.some(p => p.name === "cc-plugin-verbs"), !omitVerbs);
        ordering.push("init");
      },
      onEvent(event) {
        profile.observe(event);
        if (event.type === "system" && event.subtype?.startsWith("hook_")) hookEvents.push(event.subtype);
      },
    });
    assert.equal(result, "Fixture complete.");
    assert.deepEqual(engine.calls, Array(omitVerbs ? 1 : 2).fill({ initMatched: !omitVerbs, registryMatches: true }));
    assert.equal(turns, omitVerbs ? 2 : 4);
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
    const args = ["--bare", "--restricted", "--setting-sources", "", "--disable-slash-commands"];
    if (omitVerbs) args.push("--settings", JSON.stringify({ enabledPlugins: { "cc-plugin-verbs@builtin": false } }));
    const { stdout } = await promisify(execFile)(exe, [...args, "plugin", "list", "--json"],
      { env, cwd: workspace, windowsHide: true, timeout: 5000, maxBuffer: 65536 });
    const listed = JSON.parse(stdout);
    const names = ["cc-plugin-agents-md", "cc-plugin-plugin-authoring", "cc-plugin-privacy", "cc-plugin-verbs"];
    assert.deepEqual(listed.map(p => p.id).sort(), names.map(name => name + "@builtin"));
    assert.ok(listed.every(p => p.enabled === !(omitVerbs && p.id === "cc-plugin-verbs@builtin")));
    const details = [];
    for (const name of names) {
      const { stdout: inventory } = await promisify(execFile)(exe, [...args, "plugin", "details", name],
        { env, cwd: workspace, windowsHide: true, timeout: 5000, maxBuffer: 65536 });
      const rows = inventory.replaceAll("\r\n", "\n").split("\nComponent inventory\n")[1]?.split("\n\n")[0].trim();
      const skill = name === "cc-plugin-plugin-authoring" ? "Skills (1)  plugin-authoring" : "Skills (0)";
      assert.deepEqual(rows?.split("\n").map(line => line.trim()), [skill, "Agents (0)", "Hooks (0)", "MCP servers (0)", "LSP servers (0)"]);
      assert.ok(inventory.includes("Source: " + name + "@builtin"));
      details.push({ name, skill });
    }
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
