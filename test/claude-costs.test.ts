import assert from "node:assert/strict";
import { test } from "node:test";
import { syntheticAccounts } from "../src/api-routes/accounts.ts";
import { readClaudeCosts, claudeReports, costEndpoint } from "../src/api-routes/claude-costs.ts";

const from = Date.UTC(2026, 1, 1);
const end = Date.UTC(2026, 1, 10);
const now = end + 35 * 60_000;
const workspace = "wrkspc_sample";
test("shared workspace reports require the selected model and public key ID, never the organization total", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { store, lease, page, row } = fixture();
  t.after(() => store.close());
  const filter = { model: "claude-sonnet-4-6", apiKeyId: "apikey_Example" };
  const group = { workspace_id: workspace, model: filter.model, api_key_id: filter.apiKeyId };
  const get = (g: object) =>
    readClaudeCosts(
      store,
      lease,
      workspace,
      from,
      end,
      async (url, init) => {
        assert.deepEqual(url.searchParams.getAll("group_by[]"), ["workspace_id", "api_key_id", "model"]);
        assert.equal(url.searchParams.get("models[]"), filter.model);
        assert.equal(url.searchParams.get("api_key_ids[]"), filter.apiKeyId);
        assert.equal(new Headers(init.headers).get("x-api-key"), "synthetic-reporting");
        return Response.json({ ...page, data: [{ ...row, group: g, cost: { currency: "USD", amount: "3.930000" } }] });
      },
      filter,
    );
  assert.equal((await get(group)).cents, 4);
  for (const other of [
    row.group,
    { ...group, model: "claude-opus-5-5" },
    { ...group, api_key_id: "apikey_Unrelated" },
    { ...group, workspace_id: "wrkspc_other" },
  ])
    await assert.rejects(get(other));
});
const iso = (n: number) => new Date(n).toISOString();
function fixture() {
  const store = syntheticAccounts();
  const lease = store.enable(store.add({ provider: "claude-agent", label: "Offline", inference: "synthetic-inference", reporting: "synthetic-reporting" }).id);
  const row = { starting_at: iso(from), ending_at: iso(end), group: { workspace_id: workspace }, cost: { currency: "USD", amount: "12.500000" } };
  const page = { data: [row], has_more: false, next_page: null, data_refreshed_at: iso(now) };
  return { store, lease, row, page };
}

test("workspace costs use only the reporting lease, closed UTC coverage and decimal cents", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { store, lease, page } = fixture();
  t.after(() => store.close());
  const reports = await claudeReports(store, lease, workspace, async (url, init) => {
    assert.equal(url.origin + url.pathname, costEndpoint);
    assert.equal(url.searchParams.get("workspace_ids[]"), workspace);
    assert.equal(url.searchParams.get("group_by[]"), "workspace_id");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("x-api-key"), "synthetic-reporting");
    if (url.searchParams.get("starting_at") !== iso(from)) return Response.json({ data: [], has_more: false });
    assert.equal(url.searchParams.get("ending_at"), iso(end));
    return Response.json(page);
  })();
  assert.deepEqual(reports, [{ provider: "claude-agent", account: lease.id, month: "2026-02", through: end - 1, cents: 13, currency: "USD", revision: now }]);
});

test("incomplete, mixed, stale or withdrawn provider reports never become zero or lift a pause", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { store, lease, page, row } = fixture();
  t.after(() => store.close());
  for (const invalid of [
    { data: [] },
    { data: [row, row] },
    { has_more: true },
    { next_page: "next" },
    { data_refreshed_at: iso(end - 1) },
    { data_refreshed_at: null },
    { data: [{ ...row, group: { workspace_id: "other" } }] },
    { data: [{ ...row, ending_at: iso(end - 1) }] },
    { data: [{ ...row, cost: { amount: "0.000000", currency: "GBP" } }] },
    { data: [{ ...row, cost: { currency: "USD", amount: "1e3" } }] },
  ]) {
    await assert.rejects(readClaudeCosts(store, lease, workspace, from, end, async () => Response.json({ ...page, ...invalid })));
  }
  await assert.rejects(
    readClaudeCosts(store, lease, workspace, from, end, async () => {
      store.disable(lease.id);
      return Response.json(page);
    }),
  );
});
