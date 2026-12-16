import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CODEX_LOOPBACK_MODEL,
  CODEX_LOOPBACK_OBSERVE_PROFILE,
  CODEX_LOOPBACK_READ_PROFILE,
  CODEX_SUBSCRIPTION_READ_PROFILE,
  codexSubscriptionProfile,
  CodexTaskProtocolRefusal,
  CodexTaskThread,
  codexCallKey,
  codexPilotProfile,
  codexSubscriptionRefusal,
  creditBalance,
  pilotUsageRefusal,
  createCodexTaskLauncher,
  QUALIFIED_CODEX_BUILDS,
  QUALIFIED_CODEX_SUBSCRIPTION_BUILDS,
  releaseCodexTask,
} from "../src/knowledge/codex-task-launcher.ts";
import { ClaudeTaskTeardownError } from "../src/knowledge/claude-read-pilot.ts";
import type { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";

const windows = { skip: process.platform !== "win32" };
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-codex-unit-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
const [home, workspace, elsewhere] = ["home", "workspace", "elsewhere"].map((d) => {
  mkdirSync(join(scratch, d));
  return join(scratch, d);
});
const version = "0.174.0-alpha.17";
const threadId = "01a25f86-c566-7391-89ac-1d3e1380fc77";
const turnId = "01a25f86-c587-7a73-af2d-71bb51d07ad6";
const tools = ["memory_search", "memory_get_source"];

const init = { codexHome: home, platformFamily: "windows", userAgent: `agent-connector/${version} (Windows 10.0; x86_64) unknown` };
const started = (change: Record<string, unknown> = {}, thread: Record<string, unknown> = {}) => ({
  thread: { id: threadId, ephemeral: true, cliVersion: version, environments: [], ...thread },
  model: CODEX_LOOPBACK_MODEL,
  modelProvider: "ac-generated",
  cwd: workspace,
  instructionSources: [],
  approvalPolicy: "never",
  sandbox: { type: "readOnly" },
  ...change,
});
const call = (change: Record<string, unknown> = {}) => ({
  threadId,
  turnId,
  callId: "call_1",
  namespace: null,
  tool: "memory_search",
  arguments: { query: "x" },
  ...change,
});

function running() {
  const t = new CodexTaskThread({ home, workspace, version, model: CODEX_LOOPBACK_MODEL, provider: "ac-generated", tools });
  t.initialized(init);
  t.threadStarted(started());
  t.turnStarted({ turn: { id: turnId, status: "inProgress" } });
  return t;
}
const refusal = (reason: string) => (e: unknown) => e instanceof CodexTaskProtocolRefusal && e.reason === reason;

test("a task completes only through initialize, the exact thread, one turn and its final agent message", windows, () => {
  const t = running();
  assert.equal(t.notification("thread/status/changed", { threadId, status: { type: "active" } }), false);
  assert.equal(t.notification("item/started", { threadId, turnId, item: { type: "dynamicToolCall", namespace: null, tool: "memory_search" } }), false);
  assert.equal(t.toolCall(call()), "memory_search");
  assert.equal(t.toolCall(call({ callId: "call_2", tool: "memory_get_source" })), "memory_get_source");
  const items = [
    { type: "agentMessage", text: "first" },
    { type: "agentMessage", text: "final" },
  ];
  assert.equal(t.notification("turn/completed", { threadId, turn: { id: turnId, status: "completed", items } }), true);
  assert.equal(t.answer, "final");
  // Status and usage updates may follow; they cannot change the answer, and no call is accepted after completion.
  assert.equal(t.notification("thread/tokenUsage/updated", { threadId }), false);
  assert.throws(() => t.toolCall(call({ callId: "call_3" })), refusal("order"));
});

test("the server must report this home, Windows and the registered build", windows, () => {
  const fresh = () => new CodexTaskThread({ home, workspace, version, model: CODEX_LOOPBACK_MODEL, provider: "ac-generated", tools });
  assert.throws(() => fresh().initialized({ ...init, codexHome: elsewhere }), refusal("init-home"));
  assert.throws(() => fresh().initialized({ ...init, platformFamily: "unix" }), refusal("init-platform"));
  assert.throws(() => fresh().initialized({ ...init, userAgent: "agent-connector/0.175.0 (Windows)" }), refusal("init-build"));
  assert.throws(() => fresh().threadStarted(started()), refusal("order"));
});

test("a thread with another build, model, workspace, instructions, environment or permission is refused", windows, () => {
  const cases: [Record<string, unknown>, Record<string, unknown>, string][] = [
    [{}, { ephemeral: false }, "thread-build"],
    [{}, { cliVersion: "0.175.0" }, "thread-build"],
    [{}, { id: "not-a-thread" }, "thread-id"],
    [{ model: "gpt-5" }, {}, "thread-model"],
    [{ modelProvider: "openai" }, {}, "thread-model"],
    [{ cwd: home }, {}, "thread-workspace"],
    [{ cwd: join(workspace, "missing") }, {}, "thread-workspace"],
    [{ instructionSources: ["C:\\AGENTS.md"] }, {}, "thread-instructions"],
    [{}, { environments: [{ id: "local" }] }, "thread-environments"],
    [{ approvalPolicy: "on-request" }, {}, "thread-permission"],
    [{ sandbox: { type: "workspaceWrite" } }, {}, "thread-permission"],
  ];
  for (const [change, thread, reason] of cases) {
    const t = new CodexTaskThread({ home, workspace, version, model: CODEX_LOOPBACK_MODEL, provider: "ac-generated", tools });
    t.initialized(init);
    assert.throws(() => t.threadStarted(started(change, thread)), refusal(reason), reason);
  }
});

test("calls naming another thread, turn, tool, namespace, a reused call or non-object arguments end the task", windows, () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ threadId: randomUUID() }, "foreign-thread"],
    [{ turnId: "another-turn" }, "foreign-turn"],
    [{ tool: "exec_command" }, "tool"],
    [{ tool: "memory_propose" }, "tool"],
    [{ namespace: "memory" }, "tool"],
    [{ callId: "" }, "call-id"],
    [{ arguments: ["x"] }, "arguments"],
    [{ arguments: null }, "arguments"],
  ];
  for (const [change, reason] of cases) assert.throws(() => running().toolCall(call(change)), refusal(reason), reason);
  const t = running();
  t.toolCall(call());
  assert.throws(() => t.toolCall(call()), refusal("call-id"));
});

test("any other item type, a foreign turn, an error or a failed turn ends the task", windows, () => {
  for (const type of ["commandExecution", "fileChange", "mcpToolCall", "webSearch", "imageView", "collabAgentToolCall", "plan"])
    assert.throws(() => running().notification("item/started", { threadId, turnId, item: { type } }), refusal("item-type"), type);
  assert.throws(
    () => running().notification("item/started", { threadId, turnId, item: { type: "dynamicToolCall", namespace: null, tool: "memory_propose" } }),
    refusal("item-tool"),
  );
  assert.throws(() => running().notification("item/completed", { threadId, turnId: "other", item: { type: "agentMessage" } }), refusal("item-turn"));
  assert.throws(() => running().notification("thread/status/changed", { threadId: randomUUID() }), refusal("foreign-thread"));
  assert.throws(() => running().notification("error", { threadId }), refusal("error"));
  assert.throws(() => running().notification("turn/completed", { threadId, turn: { id: "other", status: "completed", items: [] } }), refusal("foreign-turn"));
  assert.throws(
    () => running().notification("turn/completed", { threadId, turn: { id: turnId, status: "interrupted", items: [{ type: "agentMessage", text: "x" }] } }),
    refusal("turn-status"),
  );
  assert.throws(() => running().notification("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [] } }), refusal("no-answer"));
});

test("effect-bearing notifications must name the bound thread, and the final item list is checked too", windows, () => {
  const answer = { type: "agentMessage", text: "final" };
  const completed = (items: unknown[], extra: Record<string, unknown> = { threadId }) => ({ ...extra, turn: { id: turnId, status: "completed", items } });
  assert.throws(() => running().notification("turn/completed", completed([answer], {})), refusal("foreign-thread"));
  assert.throws(() => running().notification("item/started", { turnId, item: answer }), refusal("foreign-thread"));
  assert.throws(() => running().notification("turn/started", { turn: { id: turnId } }), refusal("foreign-thread"));
  assert.throws(() => running().notification("item/completed", undefined), refusal("foreign-thread"));
  // An item never announced in a notification still ends the task when it appears in the final list.
  assert.throws(() => running().notification("turn/completed", completed([{ type: "commandExecution" }, answer])), refusal("item-type"));
  assert.throws(() => running().notification("turn/completed", completed([{ type: "somethingNew" }, answer])), refusal("item-type"));
  assert.throws(
    () => running().notification("turn/completed", completed([{ type: "dynamicToolCall", namespace: null, tool: "memory_propose" }, answer])),
    refusal("item-tool"),
  );
  assert.throws(() => running().notification("turn/completed", completed([null, answer])), refusal("item-type"));
});

test("teardown removes the scratch only once the whole tree is confirmed stopped", windows, async () => {
  const root = scratch;
  const prefix = "ac-codex-task-";
  const made = () => mkdtempSync(join(root, prefix));
  const exited = Promise.resolve();
  const ok = made();
  await releaseCodexTask({ pid: 1, exited: false, closed: exited, dir: ok, root, prefix, stop: async () => true });
  assert.equal(existsSync(ok), false);
  // A failed or unconfirmed stop keeps the scratch and fails teardown, so no answer is released.
  for (const stop of [async () => false]) {
    const kept = made();
    await assert.rejects(releaseCodexTask({ pid: 1, exited: false, closed: exited, dir: kept, root, prefix, stop }), ClaudeTaskTeardownError);
    assert.equal(existsSync(kept), true);
  }
  const noPid = made();
  await assert.rejects(
    releaseCodexTask({ pid: undefined, exited: false, closed: exited, dir: noPid, root, prefix, stop: async () => true }),
    ClaudeTaskTeardownError,
  );
  assert.equal(existsSync(noPid), true);
  // A server already known to have exited is never killed: its PID may belong to another process now.
  let kills = 0;
  const spy = async () => {
    kills++;
    return true;
  };
  const gone = made();
  await assert.rejects(releaseCodexTask({ pid: 1, exited: true, closed: exited, dir: gone, root, prefix, stop: spy }), ClaudeTaskTeardownError);
  assert.equal(kills, 0);
  assert.equal(existsSync(gone), true);
  const foreign = mkdtempSync(join(root, "other-"));
  await assert.rejects(
    releaseCodexTask({ pid: 1, exited: false, closed: exited, dir: foreign, root, prefix, stop: async () => true }),
    ClaudeTaskTeardownError,
  );
  assert.equal(existsSync(foreign), true);
});

test("call keys are stable per binding, turn and call, in the store's UUID form", () => {
  const binding = randomUUID();
  const key = codexCallKey(binding, turnId, "call_1");
  assert.match(key, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(codexCallKey(binding, turnId, "call_1"), key);
  assert.notEqual(codexCallKey(binding, turnId, "call_2"), key);
  assert.notEqual(codexCallKey(randomUUID(), turnId, "call_1"), key);
});

test("profiles pin the Codex surface and tools, and the launcher accepts only its generated loopback profile", () => {
  assert.deepEqual(
    QUALIFIED_CODEX_BUILDS.map((b) => [b.version, b.toolSurface]),
    [
      [version, undefined],
      ["0.177.4", "message_user"],
    ],
  );
  assert.notEqual(CODEX_LOOPBACK_READ_PROFILE, CODEX_LOOPBACK_OBSERVE_PROFILE);
  const store = {} as ClaudeTaskReads;
  const modelUrl = "http://127.0.0.1:4555/v1";
  assert.equal(typeof createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_READ_PROFILE, modelUrl }), "function");
  assert.equal(typeof createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_OBSERVE_PROFILE, modelUrl, observations: true }), "function");
  assert.throws(() => createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_OBSERVE_PROFILE, modelUrl }), /unavailable/);
  assert.throws(() => createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_READ_PROFILE, modelUrl, observations: true }), /unavailable/);
  for (const url of ["https://127.0.0.1:4555/v1", "http://localhost:4555/v1", "http://127.0.0.1:4555/v2", "http://10.0.0.1:4555/v1"])
    assert.throws(() => createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_READ_PROFILE, modelUrl: url }), /unavailable/, url);
});

test("the subscription recipient has its own profile and needs exactly one recipient", () => {
  const store = {} as ClaudeTaskReads;
  assert.notEqual(CODEX_SUBSCRIPTION_READ_PROFILE, CODEX_LOOPBACK_READ_PROFILE);
  // The subscription registry is separate and lists only what genuine evidence exercised: reads, and the pilot's
  // observations. Outside the pilot, subscription observations stay refused below.
  assert.deepEqual(
    QUALIFIED_CODEX_SUBSCRIPTION_BUILDS.map((b) => [b.version, b.profiles]),
    [[version, ["read", "observe", "pilot"]]],
  );
  assert.throws(() => createCodexTaskLauncher({ store, profile: codexSubscriptionProfile(true), subscription: true, observations: true }), /unavailable/);
  assert.equal(typeof createCodexTaskLauncher({ store, profile: CODEX_SUBSCRIPTION_READ_PROFILE, subscription: true }), "function");
  assert.throws(() => createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_READ_PROFILE, subscription: true }), /unavailable/);
  assert.throws(() => createCodexTaskLauncher({ store, profile: CODEX_SUBSCRIPTION_READ_PROFILE }), /unavailable/);
  assert.equal(typeof createCodexTaskLauncher({ store, profile: CODEX_SUBSCRIPTION_READ_PROFILE, subscription: true, credits: true }), "function");
  assert.throws(
    () => createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_READ_PROFILE, modelUrl: "http://127.0.0.1:4555/v1", credits: true }),
    /unavailable/,
  );
  assert.throws(
    () => createCodexTaskLauncher({ store, profile: CODEX_SUBSCRIPTION_READ_PROFILE, subscription: true, modelUrl: "http://127.0.0.1:4555/v1" }),
    /unavailable/,
  );
});

test("the subscription preflight requires a ChatGPT sign-in and ordinary included usage", () => {
  const chatgpt = { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null } };
  const window = { usedPercent: 10, windowDurationMins: 300, resetsAt: 1 };
  const snapshot = { limitId: "codex", primary: window, secondary: null, credits: null, spendControlReached: false, rateLimitReachedType: null };
  const ok = { ordinaryUsageAllowed: true, rateLimits: snapshot, rateLimitsByLimitId: { codex: snapshot } };
  assert.equal(codexSubscriptionRefusal(chatgpt, ok), undefined);
  assert.equal(codexSubscriptionRefusal({ account: { type: "apiKey" } }, ok), "account-chatgpt");
  assert.equal(codexSubscriptionRefusal({ account: null, requiresOpenaiAuth: true }, ok), "account-chatgpt");
  assert.equal(codexSubscriptionRefusal(chatgpt, null), "limit-unknown");
  // Credits beyond the plan are never drawn: anything but explicit ordinary usage refuses.
  assert.equal(codexSubscriptionRefusal(chatgpt, { ...ok, ordinaryUsageAllowed: null }), "limit-ordinary-usage");
  assert.equal(codexSubscriptionRefusal(chatgpt, { ...ok, ordinaryUsageAllowed: false }), "limit-ordinary-usage");
  const reached = { ...snapshot, rateLimitReachedType: "primary" };
  assert.equal(codexSubscriptionRefusal(chatgpt, { ...ok, rateLimitsByLimitId: { codex: reached } }), "limit-reached");
  assert.equal(
    codexSubscriptionRefusal(chatgpt, { ...ok, rateLimitsByLimitId: null, rateLimits: { ...snapshot, spendControlReached: true } }),
    "limit-reached",
  );
  // An owner-approved run may draw on purchased credits once included usage is exhausted, but never past them.
  const withCredits = (hasCredits: boolean, extra = {}) => ({
    ...ok,
    ordinaryUsageAllowed: false,
    rateLimitsByLimitId: { codex: { ...reached, credits: { hasCredits, unlimited: false, balance: hasCredits ? "10" : "0" }, ...extra } },
  });
  assert.equal(codexSubscriptionRefusal(chatgpt, withCredits(true)), "limit-ordinary-usage");
  assert.equal(codexSubscriptionRefusal(chatgpt, withCredits(true), true), undefined);
  assert.equal(codexSubscriptionRefusal(chatgpt, withCredits(false), true), "limit-ordinary-usage");
  assert.equal(codexSubscriptionRefusal(chatgpt, withCredits(true, { spendControlReached: true }), true), "limit-reached");
  assert.equal(codexSubscriptionRefusal({ account: { type: "apiKey" } }, withCredits(true), true), "account-chatgpt");
  // Missing or malformed fields refuse rather than count as unrestricted.
  const unknownSpend = withCredits(true);
  delete (unknownSpend.rateLimitsByLimitId.codex as Record<string, unknown>).spendControlReached;
  assert.equal(codexSubscriptionRefusal(chatgpt, unknownSpend, true), "limit-ordinary-usage");
  assert.equal(codexSubscriptionRefusal(chatgpt, withCredits(true, { spendControlReached: null }), true), "limit-ordinary-usage");
  assert.equal(codexSubscriptionRefusal(chatgpt, withCredits(true, { credits: null }), true), "limit-ordinary-usage");
  const { rateLimitReachedType: _, ...unreported } = snapshot;
  assert.equal(codexSubscriptionRefusal(chatgpt, { ...ok, rateLimitsByLimitId: { codex: unreported } }), "limit-reached");
});

test("pilot profiles name the case and memory tools and the recipient; pilot mode refuses the other recipient options", async () => {
  const { CasePacket } = await import("../src/knowledge/case-packet.ts");
  const packet = new CasePacket("0".repeat(64), new Map([["task.txt", "Question?"]]));
  const store = {} as ClaudeTaskReads;
  const modelUrl = "http://127.0.0.1:4555/v1";
  const memories = ["none", "read", "observe"] as const;
  const profiles = memories.flatMap((m) => [codexPilotProfile(m, false), codexPilotProfile(m, true)]);
  assert.equal(new Set([...profiles, CODEX_LOOPBACK_READ_PROFILE, CODEX_LOOPBACK_OBSERVE_PROFILE, CODEX_SUBSCRIPTION_READ_PROFILE]).size, 9);
  for (const memory of memories) {
    const pilot = { packet, memory };
    assert.equal(typeof createCodexTaskLauncher({ store, profile: codexPilotProfile(memory, false), modelUrl, pilot }), "function");
    assert.equal(typeof createCodexTaskLauncher({ store, profile: codexPilotProfile(memory, true), subscription: true, pilot }), "function");
    assert.throws(() => createCodexTaskLauncher({ store, profile: codexPilotProfile(memory, true), modelUrl, pilot }), /unavailable/);
    assert.throws(() => createCodexTaskLauncher({ store, profile: CODEX_LOOPBACK_READ_PROFILE, modelUrl, pilot }), /unavailable/);
    assert.throws(() => createCodexTaskLauncher({ store, profile: codexPilotProfile(memory, false), modelUrl, pilot, observations: false }), /unavailable/);
    // Purchased credits are an explicit owner opt-in, and only for the genuine recipient.
    assert.equal(typeof createCodexTaskLauncher({ store, profile: codexPilotProfile(memory, true), subscription: true, pilot, credits: true }), "function");
    assert.throws(() => createCodexTaskLauncher({ store, profile: codexPilotProfile(memory, false), modelUrl, pilot, credits: true }), /unavailable/);
  }
  assert.notEqual(codexPilotProfile("none", false), codexPilotProfile("read", false));
});

test("pilot tasks need headroom in every included-usage window and report the credit balance", () => {
  const window = (usedPercent: unknown) => ({ usedPercent, windowDurationMins: 300, resetsAt: 1 });
  const limits = (primary: unknown, secondary: unknown = null, credits: unknown = null) => {
    const codex = { limitId: "codex", primary, secondary, credits, spendControlReached: false, rateLimitReachedType: null };
    return { ordinaryUsageAllowed: true, rateLimits: codex, rateLimitsByLimitId: { codex } };
  };
  assert.equal(pilotUsageRefusal(limits(window(10))), undefined);
  assert.equal(pilotUsageRefusal(limits(window(10), window(89.9))), undefined);
  for (const bad of [limits(window(90)), limits(window(10), window(95)), limits(window("10")), limits(null), limits(window(10), 5), null, {}])
    assert.equal(pilotUsageRefusal(bad), "limit-headroom", JSON.stringify(bad));
  assert.equal(creditBalance(limits(window(10), null, { hasCredits: true, unlimited: false, balance: "151.66" })), "151.66");
  assert.equal(creditBalance(limits(window(10))), null);
  assert.equal(creditBalance(null), null);
});
