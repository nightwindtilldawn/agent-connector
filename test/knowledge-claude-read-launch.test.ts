import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CLAUDE_READ_BUILD,
  CLAUDE_READ_MODEL,
  claudeReadArgs,
  isolatedClaudeEnvironment,
  matchesClaudeReadInit,
  nativeReadTools,
  readRelayConfig,
  readServer,
} from "../src/knowledge/claude-read-launch.ts";

test("candidate init requires one exact peer and tool set, the pinned build, model, session and explicit empty plugin inventory", () => {
  const session = randomUUID();
  const init = {
    type: "system",
    subtype: "init",
    session_id: session,
    permissionMode: "dontAsk",
    model: CLAUDE_READ_MODEL,
    claude_code_version: CLAUDE_READ_BUILD,
    tools: [...nativeReadTools].reverse(),
    mcp_servers: [{ name: readServer, status: "connected" }],
    plugins: [],
  };
  assert.ok(matchesClaudeReadInit(init, session));
  for (const changed of [
    { plugins: undefined },
    { plugins: [{ name: "unknown" }] },
    { tools: [...nativeReadTools, "Agent"] },
    { tools: [...nativeReadTools, "Bash"] },
    { tools: [nativeReadTools[0], nativeReadTools[0]] },
    { mcp_servers: [...init.mcp_servers, ...init.mcp_servers] },
    { mcp_servers: [{ name: readServer, status: "failed" }] },
    { model: "different" },
    { permissionMode: "default" },
    { session_id: randomUUID() },
    { claude_code_version: "different" },
  ])
    assert.equal(matchesClaudeReadInit({ ...init, ...changed }, session), false);
});

test("candidate builds child argv and environment without inherited owner settings, provider credentials or shells", () => {
  const args = claudeReadArgs(randomUUID(), "fixture-mcp.json");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--setting-sources") + 1], "");
  for (const flag of ["--print", "--bare", "--restricted", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"])
    assert.ok(args.includes(flag));
  assert.throws(() => claudeReadArgs("unbound", "unused"));
  const env = isolatedClaudeEnvironment("fixture", "system");
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "HTTP_PROXY", "NODE_OPTIONS", "BASH_ENV"]) assert.ok(!(key in env));
  const { mcpServers } = readRelayConfig("fixture-data");
  assert.deepEqual(Object.keys(mcpServers), [readServer]);
  assert.deepEqual(mcpServers[readServer].env, {
    AGENT_CONNECTOR_DATA: "fixture-data",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
  });
});
