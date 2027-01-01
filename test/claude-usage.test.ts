import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { syntheticAccounts } from "../src/api-routes/accounts.ts";
import { readClaudeUsage, usageEndpoint, type UsageQuery } from "../src/api-routes/claude-usage.ts";

const from = Date.UTC(2026, 0, 1);
const end = Date.UTC(2026, 0, 14);
const now = Date.UTC(2026, 0, 15);
const iso = (at: number) => new Date(at).toISOString();
const workspace = "wrkspc_Offline";
const apiKeyId = "apikey_Offline";
const model = "claude-sonnet-4-6";
const query: UsageQuery = { workspace, from, end, groupBy: "model" };
const group = { workspace_id: workspace, model, api_key_id: null };
const usage = {
  requests: 2,
  uncached_input_tokens: 500,
  output_tokens: 100,
  cache_read_input_tokens: 50,
  cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 },
  server_tool_use: { web_search_requests: 1 },
  total_tokens: 680,
};
const row = { starting_at: iso(from), ending_at: iso(end), group, usage };
const page = { data: [row], data_refreshed_at: iso(now), has_more: false, next_page: null };
const denied = /Claude usage report unavailable or incomplete/;

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const store = syntheticAccounts();
  t.after(() => store.close());
  const input = { provider: "claude-agent", label: "Offline", inference: "synthetic-inference", reporting: "synthetic-reports" };
  const lease = store.enable(store.add(input).id);
  return { store, lease, input };
}

test("read-only model usage spans one consistent export, counts cache types once and drops unrelated metadata", async (t) => {
  const { store, lease } = fixture(t);
  const calls: URL[] = [];
  const report = await readClaudeUsage(store, lease, { ...query, apiKeyId }, async (url, init) => {
    calls.push(url);
    assert.equal(url.origin + url.pathname, usageEndpoint);
    assert.equal(url.searchParams.get("starting_at"), iso(from));
    assert.equal(url.searchParams.get("ending_at"), iso(end));
    assert.equal(url.searchParams.get("workspace_ids[]"), workspace);
    assert.equal(url.searchParams.get("api_key_ids[]"), apiKeyId);
    assert.deepEqual(url.searchParams.getAll("group_by[]"), ["workspace_id", "model", "api_key_id"]);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("x-api-key"), "synthetic-reports");
    assert.equal(new Headers(init.headers).get("anthropic-beta"), "analytics-usage-cost-2026-08-24");
    const next = calls.length === 2;
    const bucket = { ...group, model: next ? "claude-other" : model, api_key_id: apiKeyId, actor: "not-retained" };
    return Response.json({ ...page, data: [{ ...row, group: bucket }], has_more: !next, next_page: next ? null : "cursor 1" });
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].searchParams.get("page"), null);
  assert.equal(calls[1].searchParams.get("page"), "cursor 1");
  assert.deepEqual(
    report.rows.map((item) => item.model),
    [model, "claude-other"],
  );
  assert.ok(report.rows.every((item) => item.apiKeyId === apiKeyId));
  assert.equal(report.refreshedAt, now);
  assert.deepEqual(report.totals, {
    requests: 4,
    uncachedInputTokens: 1000,
    outputTokens: 200,
    cacheReadInputTokens: 100,
    cacheCreation5mInputTokens: 40,
    cacheCreation1hInputTokens: 20,
    totalTokens: 1360,
    webSearchRequests: 2,
  });
  assert.doesNotMatch(JSON.stringify(report), /not-retained|synthetic-|cursor/);
});

test("API key ID groups preserve unattributed traffic and enforce an optional key filter", async (t) => {
  const { store, lease } = fixture(t);
  const byKey = { ...query, groupBy: "api_key_id" as const };
  const data = [apiKeyId, null].map((api_key_id) => ({ ...row, group: { ...group, model: null, api_key_id } }));
  const report = await readClaudeUsage(store, lease, byKey, async (url) => {
    assert.deepEqual(url.searchParams.getAll("group_by[]"), ["workspace_id", "api_key_id"]);
    return Response.json({ ...page, data });
  });
  assert.deepEqual(
    report.rows.map((item) => item.apiKeyId),
    [apiKeyId, null],
  );
  assert.equal(report.totals.requests, 4);
  await assert.rejects(
    readClaudeUsage(store, lease, { ...byKey, apiKeyId }, async () => Response.json({ ...page, data })),
    denied,
  );
});

test("missing, out-of-scope, stale, malformed and non-additive exports cannot produce a total", async (t) => {
  const { store, lease } = fixture(t);
  for (const invalid of [
    { data: [] },
    { data: [row, row] },
    { has_more: true },
    { next_page: "unexpected" },
    { data_refreshed_at: iso(end - 1) },
    { data_refreshed_at: iso(now + 1) },
    { data_refreshed_at: null },
    { data: [{ ...row, starting_at: iso(from + 1) }] },
    { data: [{ ...row, ending_at: iso(end + 1) }] },
    { data: [{ ...row, group: { ...group, workspace_id: "wrkspc_Other" } }] },
    { data: [{ ...row, group: { ...group, model: undefined } }] },
    { data: [{ ...row, group: { ...group, model: "synthetic-reports" } }] },
    ...[
      { requests: -1 },
      { requests: 2.5 },
      { requests: "2" },
      { requests: Number.MAX_SAFE_INTEGER + 1 },
      { cache_creation: {} },
      { total_tokens: 681 },
      { server_tool_use: null },
    ].map((change) => ({ data: [{ ...row, usage: { ...usage, ...change } }] })),
  ])
    await assert.rejects(
      readClaudeUsage(store, lease, query, async () => Response.json({ ...page, ...invalid })),
      denied,
    );
});

test("pagination never publishes a partial or duplicate result after withdrawal, changed export or bad cursor", async (t) => {
  const { store, lease } = fixture(t);
  const first = { ...page, has_more: true, next_page: "next" };
  const data = [{ ...row, group: { ...group, model: null } }];
  for (const second of [page, { ...page, data, data_refreshed_at: iso(now - 1) }, { ...first, data }]) {
    await assert.rejects(
      readClaudeUsage(store, lease, query, async (url) => Response.json(url.searchParams.has("page") ? second : first)),
      denied,
    );
  }
  await assert.rejects(
    readClaudeUsage(store, lease, query, async () => {
      throw Error("synthetic-reports");
    }),
    { message: "Claude usage report unavailable or incomplete." },
  );
  let calls = 0;
  await assert.rejects(
    readClaudeUsage(store, lease, query, async () => {
      calls++;
      store.disable(lease.id);
      return Response.json(first);
    }),
    denied,
  );
  assert.equal(calls, 1);
});

test("invalid bounds, non-reporting credentials, copied grants and other providers never reach transport", async (t) => {
  const { store, lease, input } = fixture(t);
  let calls = 0;
  const read = async () => {
    calls++;
    return Response.json(page);
  };
  for (const change of [
    { from: from + 1 },
    { end: now + 3600000 },
    { end: from },
    { from: from - 31 * 86400000 },
    { workspace: "" },
    { apiKeyId: input.inference },
  ])
    await assert.rejects(readClaudeUsage(store, lease, { ...query, ...change }, read), denied);
  for (const other of [
    { ...lease },
    store.enable(store.add({ ...input, reporting: undefined }).id),
    store.enable(store.add({ ...input, provider: "other" }).id),
  ]) {
    await assert.rejects(readClaudeUsage(store, other, query, read), denied);
  }
  assert.equal(calls, 0);
});
