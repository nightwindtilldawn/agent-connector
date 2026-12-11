import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  CLAUDE_READ_MODEL,
  claudeReadArgs,
  isolatedClaudeEnvironment,
  matchesClaudeReadInit,
  nativeObserveTools,
  nativePilotTools,
  nativeReadTools,
  observeClaudeReadProfile,
  parseQualifiedBuilds,
  QUALIFIED_CLAUDE_BUILDS,
  readRelayConfig,
  readServer,
} from "../src/knowledge/claude-read-launch.ts";

const CLAUDE_READ_BUILD = QUALIFIED_CLAUDE_BUILDS.at(-1)!.version;

function bareInit(session: string) {
  return {
    type: "system",
    subtype: "init",
    session_id: session,
    permissionMode: "dontAsk",
    model: CLAUDE_READ_MODEL,
    claude_code_version: CLAUDE_READ_BUILD,
    tools: [...nativeReadTools].reverse(),
    mcp_servers: [{ name: readServer, status: "connected" }],
    plugins: ["cc-plugin-privacy", "cc-plugin-verbs", "cc-plugin-agents-md", "cc-plugin-plugin-authoring"].map((name) => ({
      name,
      path: "builtin",
      source: name + "@builtin",
    })),
    skills: [],
    slash_commands: [],
    agents: ["statusline-setup", "Plan", "claude", "Explore", "general-purpose"],
    additional_directories: [],
  };
}

test("bare init requires the pinned build and exact builtin sources, tools, peer, model and effective capabilities", () => {
  const session = randomUUID();
  const init = bareInit(session);
  assert.ok(matchesClaudeReadInit(init, session, CLAUDE_READ_BUILD));
  for (const changed of [
    { plugins: undefined },
    { plugins: [] },
    { plugins: init.plugins.slice(1) },
    { plugins: [init.plugins[1], ...init.plugins.slice(1)] },
    { plugins: [{ ...init.plugins[0], source: "cc-plugin-privacy@different" }, ...init.plugins.slice(1)] },
    { plugins: [{ ...init.plugins[0], path: "project" }, ...init.plugins.slice(1)] },
    { skills: ["plugin-authoring"] },
    { skills: undefined },
    { slash_commands: ["plugin-authoring"] },
    { slash_commands: undefined },
    { agents: [...init.agents, "new-helper"] },
    { additional_directories: ["other-project"] },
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
    assert.equal(matchesClaudeReadInit({ ...init, ...changed }, session, CLAUDE_READ_BUILD), false);
});

test("init must name the hashed build, and that build must be registered", () => {
  const session = randomUUID();
  assert.deepEqual(
    QUALIFIED_CLAUDE_BUILDS.map((b) => [b.version, b.profiles]),
    [
      ["2.1.337", ["read"]],
      ["2.1.341", ["read", "observe", "pilot"]],
      ["2.1.345", ["read", "observe", "pilot"]],
      ["2.1.346", ["read", "observe", "pilot"]],
    ],
  );
  for (const { version } of QUALIFIED_CLAUDE_BUILDS) assert.ok(matchesClaudeReadInit({ ...bareInit(session), claude_code_version: version }, session, version));
  // Another registered version than the executable the launcher hashed is refused.
  assert.equal(matchesClaudeReadInit({ ...bareInit(session), claude_code_version: "2.1.337" }, session, "2.1.341"), false);
  assert.equal(matchesClaudeReadInit({ ...bareInit(session), claude_code_version: "2.1.341" }, session, "2.1.337"), false);
  for (const version of ["2.1.340", "2.1.342", "", undefined])
    assert.equal(matchesClaudeReadInit({ ...bareInit(session), claude_code_version: version }, session, version as string), false);
});

test("a malformed build registry admits no build", () => {
  const good = { version: "9.9.9", sha256: "a".repeat(64), qualified: "2026-12-10", evidence: "report", profiles: ["read"] };
  assert.equal(parseQualifiedBuilds([good]).length, 1);
  assert.equal(parseQualifiedBuilds([{ ...good, profiles: ["read", "observe"] }]).length, 1);
  // The pilot capability names its own evidence, and only with that capability.
  const pilot = { ...good, profiles: ["read", "observe", "pilot"], pilotEvidence: "smoke" };
  assert.equal(parseQualifiedBuilds([pilot])[0]?.pilotEvidence, "smoke");
  assert.equal(parseQualifiedBuilds([good])[0]?.pilotEvidence, undefined);
  for (const raw of [
    null,
    {},
    [],
    [{ ...good, extra: 1 }],
    [{ ...good, version: "9.9" }],
    [{ ...good, sha256: "A".repeat(64) }],
    [{ ...good, sha256: "a".repeat(63) }],
    [{ ...good, qualified: "10 Dec" }],
    [{ ...good, evidence: "" }],
    [{ ...good, profiles: undefined }],
    [{ ...good, profiles: [] }],
    [{ ...good, profiles: ["observe"] }],
    [{ ...good, profiles: ["read", "read"] }],
    [{ ...good, profiles: ["read", "write"] }],
    [{ ...good, profiles: "read" }],
    [{ ...good, profiles: ["read", "pilot"] }],
    [{ ...good, pilotEvidence: "smoke" }],
    [{ ...pilot, pilotEvidence: "" }],
    [{ ...pilot, pilotEvidence: 1 }],
    [good, { ...good, version: "9.9.10" }],
    [good, { ...good, sha256: "b".repeat(64) }],
    [good, null],
  ])
    assert.deepEqual(parseQualifiedBuilds(raw), [], JSON.stringify(raw));
});

test("a fresh session remains closed until init and cannot regain the match after a change", () => {
  const session = randomUUID();
  const init = bareInit(session);
  for (const change of [
    init,
    { type: "system", subtype: "commands_changed", commands: [] },
    { type: "system", subtype: "hook_started" },
    { type: "system", subtype: "unrecognized" },
  ]) {
    const profile = observeClaudeReadProfile(session, CLAUDE_READ_BUILD);
    profile.observe({ type: "system", subtype: "ui_invalidate" });
    assert.equal(profile.matches(), false);
    profile.observe(init);
    profile.observe({ type: "assistant", session_id: session });
    assert.ok(profile.matches());
    profile.observe(change);
    assert.equal(profile.matches(), false);
    profile.observe(init);
    assert.equal(profile.matches(), false);
  }
  const before = observeClaudeReadProfile(session, CLAUDE_READ_BUILD);
  before.observe({ type: "system", subtype: "hook_started" });
  before.observe(init);
  assert.equal(before.matches(), false);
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

test("only the two qualified memory tool sets reach the native argv; observations change the profile pin", async () => {
  const { LOOPBACK_WORKBENCH_OBSERVE_PROFILE, LOOPBACK_WORKBENCH_READ_PROFILE, WORKBENCH_CLAUDE_READ_PROFILE } = await import(
    "../src/knowledge/claude-task-launcher.ts"
  );
  const allowed = (args: string[]) => args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
  const read = claudeReadArgs(randomUUID(), "fixture-mcp.json");
  assert.deepEqual(allowed(read), [...nativeReadTools]);
  const observe = claudeReadArgs(randomUUID(), "fixture-mcp.json", undefined, nativeObserveTools);
  assert.deepEqual(allowed(observe), [...nativeReadTools, `mcp__${readServer}__memory_propose`]);
  assert.match(observe[observe.indexOf("--system-prompt") + 1], /observation tools/);
  assert.throws(() => claudeReadArgs(randomUUID(), "fixture-mcp.json", undefined, [...nativeObserveTools]));
  assert.throws(() => claudeReadArgs(randomUUID(), "fixture-mcp.json", undefined, [...nativeReadTools, "Bash"]));
  assert.equal(new Set([LOOPBACK_WORKBENCH_OBSERVE_PROFILE, LOOPBACK_WORKBENCH_READ_PROFILE, WORKBENCH_CLAUDE_READ_PROFILE]).size, 3);
});

test("pilot roles get the case tools, their memory tools, and every other offered pilot tool disallowed", () => {
  const between = (args: string[], from: string, to: string) => args.slice(args.indexOf(from) + 1, args.indexOf(to));
  const caseTools = [`mcp__${readServer}__case_list`, `mcp__${readServer}__case_read`];
  for (const [memory, extra] of [
    ["none", []],
    ["read", [...nativeReadTools]],
    ["observe", [...nativeObserveTools]],
  ] as const) {
    const tools = nativePilotTools[memory];
    const args = claudeReadArgs(randomUUID(), "fixture-mcp.json", undefined, tools);
    assert.deepEqual(between(args, "--allowedTools", "--disallowedTools"), [...caseTools, ...extra]);
    const disallowed = between(args, "--disallowedTools", "--permission-mode");
    assert.deepEqual(
      disallowed.filter((t) => t.startsWith("mcp__")),
      nativePilotTools.observe.filter((t) => !tools.includes(t)),
    );
    assert.match(args[args.indexOf("--system-prompt") + 1], memory === "none" ? /case file tools\.$/ : /memory tools\.$/);
  }
  // Only the frozen lists qualify: an equal copy is still refused.
  assert.throws(() => claudeReadArgs(randomUUID(), "fixture-mcp.json", undefined, [...nativePilotTools.read]));
});
