import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { claudeSdkClient, clientAdapters } from "../src/agents/client-adapters.ts";
import { gatewayCurrent, meteredHttp } from "../src/api-routes/metered-http.ts";
import { openClaudeClient, runClaude } from "../src/api-routes/claude-sdk.ts";
import { samples } from "../src/api-routes/workbench.ts";
import { Billing } from "../src/billing.ts";
import { inspectClient, type CompatibilityReport } from "../src/client-compatibility.ts";
import { sample } from "./fixtures/sample-client.ts";

function attempt(client: CompatibilityReport, url: string, key: string) {
  return {
    client,
    url,
    key,
    signal: new AbortController().signal,
    prompt: samples.hello,
    profile: "unavailable",
    approve: async () => assert.fail("No tool may run."),
    onText: () => assert.fail("No output expected."),
  };
}

test("Claude SDK image changes retire passive checks and cannot transfer subscription or execution authority", async (t) => {
  const f = sample(t);
  assert(clientAdapters.includes(claudeSdkClient));
  assert.equal(claudeSdkClient.watchEnrolled, undefined);
  assert.equal(claudeSdkClient.version, undefined);
  f.machine.file = "C:\\fixture\\claude.exe";
  f.machine.publisher = claudeSdkClient.publisher;
  const measure = f.checks.measure;
  f.checks.measure = (path, use, signal) => measure(path, (image) => use({ ...image, product: "Claude Code" }), signal);
  async function scan(channel: string) {
    return inspectClient(f.db, { ...claudeSdkClient, channel, locate: async () => f.machine.file }, f.signal.signal, undefined, f.checks);
  }
  const subscription = await scan("claude-native");
  const first = await scan(claudeSdkClient.channel);
  assert.notEqual(subscription.identity, first.identity);
  assert.equal(first.stageIntegrity, true);
  f.machine.sha = "b".repeat(64);
  f.machine.id = "new";
  f.machine.stage = false;
  const changed = await scan(claudeSdkClient.channel);
  assert.notEqual(changed.identity, first.identity);
  assert.equal(changed.stageIntegrity, false);
  assert.equal(f.counts.stage, 3);
  assert.equal(f.counts.runs, 0);
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
  const gateway = await meteredHttp({ requests: new Billing(f.db).requests, task: "unavailable", current: () => true, prepare: () => assert.fail() });
  try {
    for (const report of [subscription, first, changed, { ...first, channel: "claude-agent-sdk" }]) {
      await assert.rejects(runClaude(attempt(report, gateway.url, gateway.key)), /selection changed/);
    }
    const input = attempt(first, gateway.url, gateway.key);
    await assert.rejects(runClaude({ ...input, prompt: "Arbitrary prompt." }), /Unapproved prompt/);
    await assert.rejects(runClaude({ ...input, resume: "..\\other" }), /Invalid offline/);
  } finally {
    await gateway.close();
  }
});

test("SDK only accepts an exact metered listener and rechecks a withdrawn turn before client access", async (t) => {
  const f = sample(t);
  const client = await f.scan();
  let allowed = true;
  const turn = { requests: new Billing(f.db).requests, task: "unavailable", current: () => allowed, prepare: () => assert.fail() };
  const first = await meteredHttp(turn);
  const second = await meteredHttp(turn);
  try {
    const input = attempt(client, first.url, first.key);
    assert(gatewayCurrent(first.url, first.key));
    for (const url of [second.url, first.url + "/", first.url + "@localhost", "https://example.invalid"]) {
      await assert.rejects(runClaude({ ...input, url }), /Invalid offline/);
    }
    for (const key of [second.key, randomUUID(), "provider-key"]) {
      await assert.rejects(runClaude({ ...input, key }), /Invalid offline/);
    }
    allowed = false;
    assert(!gatewayCurrent(first.url, first.key));
    await assert.rejects(runClaude(input), /Invalid offline/);
  } finally {
    await first.close();
    await second.close();
  }
  allowed = true;
  assert(!gatewayCurrent(first.url, first.key));
  assert(!gatewayCurrent(second.url, second.key));
});

test("cancellation before preflight or admission never starts an SDK client", async (t) => {
  const f = sample(t);
  const client = await f.scan();
  const signal = AbortSignal.abort();
  await assert.rejects(openClaudeClient(signal), { name: "AbortError" });
  await assert.rejects(runClaude({ ...attempt(client, "", ""), signal }), { name: "AbortError" });
});
