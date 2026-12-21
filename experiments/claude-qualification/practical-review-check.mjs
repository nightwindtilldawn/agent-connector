// A compatibility check only. No provider account, live grants or registration.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { installedClaudeExecutable } from "../../src/knowledge/claude-read-launch.ts";
import { practicalModel, reviewArgs, reviewConfigurationValid, reviewEnvironment, readReviewResult } from "../../src/agents/claude-practical.ts";
import { startJsonProcess } from "../../src/quotas.ts";
import { startScriptedModel } from "./scripted-model.mjs";

const [version, digest, scenario, ...extra] = process.argv.slice(2);
assert.ok(!scenario || scenario === "quota-exhausted");
assert.ok(process.platform === "win32" && process.arch === "x64" && !extra.length && /^\d+\.\d+\.\d+$/.test(version) && /^[a-f0-9]{64}$/.test(digest));
const binary = await installedClaudeExecutable();
assert.equal(binary.sha256, digest);
const session = randomUUID(), reply = randomUUID();
const parent = await realpath(tmpdir());
const root = await mkdtemp(join(parent, "ac-practical-qualification-"));
let server, proc;
async function control(subtype) {
  const request_id = randomUUID();
  proc.send({ type: "control_request", request_id, request: { subtype, skip_behaviors: true } });
  const event = await proc.next(() => true, Date.now() + 15000);
  assert.ok(event?.type === "control_response" && event.response?.request_id === request_id && event.response.subtype === "success");
  return event.response.response;
}
try {
  for (const name of ["profile", "temp", "claude", "cwd"]) await mkdir(join(root, name));
  server = await startScriptedModel(false, false, undefined, undefined, scenario || (() => [{ type: "text", text: reply }]));
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const env = { ...reviewEnvironment(root, process.env.SystemRoot), ANTHROPIC_BASE_URL: server.url, ANTHROPIC_API_KEY: server.token };
  proc = startJsonProcess([binary.exe], reviewArgs(session), { cwd: join(root, "cwd"), env, inheritEnv: false });
  assert.ok(proc.launchedWith(binary.exe, reviewArgs(session)));
  assert.ok(!proc.launchedWith(binary.exe, reviewArgs(randomUUID())));
  const init = await control("initialize");
  assert.equal(init.claude_code_version, version);
  assert.equal(init.pid, proc.pid);
  assert.equal(init.fast_mode_state, "off");
  assert.equal(init.account.apiKeySource, "ANTHROPIC_API_KEY");
  assert.equal(init.current_permission_mode, "dontAsk");
  assert.equal(init.session_state, "idle");
  assert.ok(reviewConfigurationValid(await control("get_settings")));
  const usage = await control("get_usage");
  assert.notEqual(usage.rate_limits_available, true);
  assert.equal(server.requests.messages, 0);
  // Synthetic API key is explicitly ineligible for subscription dispatch.
  // Only this offline loopback fixture supplies the following synthetic turn.
  proc.send({ type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: "Check the generated sample." } });
  const frames = [];
  const deadline = Date.now() + 30000;
  while (frames.at(-1)?.type !== "result") {
    const m = await proc.next(() => true, deadline);
    assert.ok(m && Date.now() < deadline && m.session_id === session);
    frames.push(m);
  }
  // The real parser must refuse this API-key transcript. Exercise the positive
  // shape separately, replacing only that field in an in-memory fixture copy.
  const parse = (rows) => readReviewResult({next: async () => {assert.ok(rows.length);return rows.shift();}}, session, () => true, deadline);
  const startup = frames.find(m => m.type === "system" && m.subtype === "init");
  assert.equal(startup.apiKeySource,"ANTHROPIC_API_KEY");
  assert.equal((await parse([...frames])).state, "incomplete");
  const parsed = await parse(frames.map(m => m === startup ? {...m,apiKeySource:"none"} : m));
  if (scenario) assert.ok(frames.some(m => m.type === "assistant" && m.error === "rate_limit"));
  assert.deepEqual(parsed, scenario ? {state:"paused",reason:"quota"} : {state:"complete",text:reply});
  assert.equal(server.requests.messages, 1);
  assert.equal(server.requests.rejected + server.requests.unexpectedPath, 0);
  assert.deepEqual(await installedClaudeExecutable(), binary);
} finally {
  proc?.close();
  await server?.close();
  if (proc) assert.ok(await Promise.race([proc.stopped.then(() => true), delay(5000, false, {ref:false})]));
  assert.ok(dirname(root) === parent && basename(root).startsWith("ac-practical-qualification-") && await realpath(root) === root);
  await rm(root, { recursive: true, maxRetries: 4 });
}
console.log(JSON.stringify({version, digest, model: practicalModel, recipient:"synthetic loopback", scenario:scenario ?? "success", requests:server.requests, fast:false, tools:0, plugins:0, stopped:true, registered:false}));
