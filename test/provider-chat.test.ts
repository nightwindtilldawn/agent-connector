import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../src/db.ts";
import { previewChat, type PreviewTransport } from "../src/api-routes/provider-chat.ts";
import { simulation } from "../src/api-routes/provider-simulation.ts";
import { apiProviders, type ApiProvider } from "../src/api-routes/provider-catalog.ts";
import { textModels } from "../src/api-routes/provider-models.ts";
import { price } from "../src/api-routes/pricing.ts";
import { collectWindow, providerStatement, costRequest, type CostWindow } from "../src/api-routes/provider-costs.ts";
import { textReceipt } from "../src/api-routes/provider-text.ts";

const limits = { monthlyCents: 100, taskCents: 25, stopPercent: 99 };
function fixture(t: TestContext, provider: ApiProvider, wrap: (source: PreviewTransport) => PreviewTransport = (s) => s, rule = limits) {
  const dir = mkdtempSync(join(tmpdir(), "ac-four-"));
  const file = join(dir, "chat.sqlite");
  function open() {
    const db = openDb(file);
    const source = simulation(db, provider, 5);
    const chat = previewChat(db, provider, rule, wrap(source), 1000);
    return {
      ...chat,
      source,
      db,
      async close() {
        await chat.close();
        db.close();
      },
    };
  }
  let current = open();
  t.after(async () => {
    await current.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get chat() {
      return current;
    },
    async reopen() {
      await current.close();
      current = open();
      return current;
    },
  };
}
type Chat = ReturnType<typeof fixture>["chat"];
const prompt = (chat: Chat, text = "First turn") => ({ revision: chat.view().revision, action: "prompt" as const, text });
async function send(chat: Chat, text?: string) {
  const action = prompt(chat, text);
  chat.change(action);
  assert.throws(() => chat.change(action));
  await chat.idle();
  assert.equal(chat.view().status, "completed", chat.view().notice);
}
for (const { id } of apiProviders) {
  test(id + " both models, continuity, metering, automatic statement and recovery", async (t) => {
    const requests: Request[] = [];
    const f = fixture(t, id, (s) => ({
      ...s,
      send(req) {
        requests.push(req.clone());
        return s.send(req);
      },
    }));
    const c = f.chat;
    const choices = textModels.filter((m) => m.provider === id);
    assert.equal(choices.length, 2);
    const first = c.view();
    assert.throws(() => c.change({ action: "new", revision: first.revision, model: textModels.find((m) => m.provider !== id)!.id }));
    assert.throws(() => c.change({ ...prompt(c), price: 1 } as ReturnType<typeof prompt>));
    await send(c);
    await send(c, "What came before?");
    const { turns, estimatedMicros, reservedCents } = c.view();
    assert.equal(reservedCents, 0);
    assert.equal(turns.length, 2);
    assert.match(turns[1].text, /First turn/);
    assert.ok(turns[1].measurement!.cached! > 0);
    assert.equal(
      estimatedMicros,
      turns.reduce((sum, t) => sum + t.measurement!.micros, 0),
    );
    assert.equal(requests.length, 2);
    assert.equal(
      new URL(requests[1].url).hostname,
      { "openai-api": "api.openai.com", "gemini-api": "generativelanguage.googleapis.com", "xai-api": "api.x.ai", "deepseek-api": "api.deepseek.com" }[id],
    );
    const body = await requests[1].json();
    assert.equal((body.messages ?? body.input ?? body.contents).length, 3);
    c.change({ revision: c.view().revision, action: "new", model: choices[1].id });
    assert.equal(c.view().turns.length, 0);
    await send(c, "Different model");
    assert.equal(c.view().turns[0].measurement!.model, choices[1].id);
    for (let i = 0; i < 35 && c.view().reportStatus !== "current"; i++) await wait(100);
    assert.equal(c.view().reportStatus, "current");
    assert.equal(c.view().reportedCents, 0);
    const stale = prompt(c);
    const after = await f.reopen();
    assert.equal(after.view().model, choices[1].id);
    after.change({ action: "select", revision: after.view().revision, id: first.id });
    assert.equal(after.view().model, choices[0].id);
    assert.deepEqual(after.view().turns, turns);
    assert.equal(requests.length, 3);
    assert.throws(() => after.change(stale));
  });
  test(id + " lost usage retains the original hold and refuses replay", async (t) => {
    const f = fixture(t, id, (s) => ({
      ...s,
      async send(req) {
        const data = await (await s.send(req)).json();
        delete data.usage;
        delete data.usageMetadata;
        return Response.json(data);
      },
    }));
    const c = f.chat;
    c.change(prompt(c));
    await c.idle();
    assert.equal(c.view().status, "failed");
    assert.equal(c.view().reservedCents, 25);
    assert.equal(c.view().estimatedMicros, 0);
    const next = await f.reopen();
    assert.equal(next.view().reservedCents, 25);
    assert.throws(() => next.change(prompt(next)));
  });
  test(id + " contradictory detail retains the full hold across restart", async (t) => {
    const f = fixture(t, id, (s) => ({
      ...s,
      async send(req) {
        const r = await (await s.send(req)).json();
        switch (id) {
          case "openai-api":
            r.usage.input_tokens_details.text_tokens = r.usage.input_tokens + 10000;
            break;
          case "gemini-api":
            r.usageMetadata.cacheTokensDetails = [{ modality: "TEXT", tokenCount: 123456 }];
            break;
          case "deepseek-api":
            r.usage.completion_tokens_details = { reasoning_tokens: r.usage.completion_tokens };
            break;
          case "xai-api":
            r.usage.output_tokens_details.reasoning_tokens = r.usage.output_tokens;
            break;
        }
        return Response.json(r);
      },
    }));
    const c = f.chat;
    c.change(prompt(c));
    await c.idle();
    assert.equal(c.view().status, "failed");
    assert.equal(c.view().reservedCents, 25);
    assert.equal(c.view().turns[0].measurement, undefined);
    const next = await f.reopen();
    await next.poll();
    assert.equal(next.view().reservedCents, 25);
    assert.throws(() => next.change(prompt(next)));
  });
}
test("Gemini accepts exact text-only details and refuses contradictory prompt, candidate and cache counts", async () => {
  const model = textModels.find((m) => m.provider === "gemini-api")!;
  const detail = (tokenCount: number) => [{ modality: "TEXT", tokenCount }];
  const usage = {
    promptTokenCount: 14,
    cachedContentTokenCount: 3,
    candidatesTokenCount: 10,
    thoughtsTokenCount: 4,
    totalTokenCount: 28,
    promptTokensDetails: detail(14),
    candidatesTokensDetails: detail(10),
    cacheTokensDetails: detail(3),
  };
  const read = (patch: object) =>
    textReceipt(
      model,
      Response.json({
        modelVersion: model.id,
        responseId: "fixture",
        usageMetadata: { ...usage, ...patch },
        candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "Example" }] } }],
      }),
      100,
    );
  assert.equal((await read({})).usage.tokens.reasoning, 4);
  for (const patch of [
    { promptTokensDetails: detail(-1) },
    { candidatesTokensDetails: detail(14) },
    { cacheTokensDetails: detail(4) },
    { promptTokensDetails: [...detail(7), ...detail(7)] },
    { candidatesTokenCount: 0, candidatesTokensDetails: [], thoughtsTokenCount: 14 },
  ])
    await assert.rejects(read(patch));
});
test("an interrupted breakdown write retains unknown details instead of inventing zeros", async (t) => {
  const f = fixture(t, "openai-api");
  const c = f.chat;
  await send(c);
  c.db.exec("CREATE TRIGGER reject_breakdown BEFORE INSERT ON chat_breakdown BEGIN SELECT RAISE(ABORT,'interrupted');END");
  c.change(prompt(c, "Second turn"));
  await c.idle();
  const state = (await f.reopen()).view();
  assert.equal(state.reservedCents, 25);
  assert.equal(state.blocked, true);
  const m = state.turns[1].measurement!;
  assert.ok(m.input > 0 && m.output > 0);
  assert.equal(m.provisional, false);
  assert.equal(m.cached, undefined);
  assert.equal(m.reasoning, undefined);
  assert.equal(state.turns[0].measurement!.cached, 0);
});
test("prices include cache hits once, reasoning once and round up only on the final sum", () => {
  const expected = [5250 + 75, 1450 + 20, 1500 + 6, 5280 + 44, 8000 + 500, 3750 + 200, 2800 + 30, 1750 + 25];
  for (const [i, m] of textModels.entries()) {
    const usage = { tariff: m.tariff, input: 2000, cached: 1000, output: 1000, reasoning: 900 };
    assert.equal(price(usage)?.micros, expected[i]);
    for (const change of [{ tariff: "unknown" }, { cached: 2001 }, { reasoning: 1001 }, { audio: 42 }, { input: 0 }])
      assert.equal(price({ ...usage, ...change }), undefined);
  }
});
test("missing, contradictory and non-text usage never produces a receipt", async () => {
  const model = textModels[0];
  const usage = { input_tokens: 20, output_tokens: 10, total_tokens: 30 };
  const valid = {
    id: "resp_x",
    model: model.id,
    status: "completed",
    usage,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
  };
  for (const change of [
    { id: "" },
    { model: "other" },
    { status: "failed" },
    { output: [{ type: "web_search_call" }] },
    { usage: { ...usage, total_tokens: 35 } },
    { usage: { ...usage, charge: 1 } },
    { usage: { ...usage, input_tokens_details: { audio_tokens: 5 } } },
  ]) {
    await assert.rejects(textReceipt(model, Response.json({ ...valid, ...change }), 10));
  }
  await assert.rejects(textReceipt(model, Response.json(valid), 9));
});
test("truncated reply can continue from measured history", async (t) => {
  let sent = 0;
  const c = fixture(t, "xai-api", (s) => ({
    ...s,
    async send(req) {
      const r = await s.send(req);
      if (sent++) return r;
      return Response.json({ ...(await r.json()), status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    },
  })).chat;
  c.change(prompt(c));
  await c.idle();
  assert.equal(c.view().canContinue, true);
  c.change({ revision: c.view().revision, action: "continue" });
  await c.idle();
  assert.equal(c.view().status, "completed");
  assert.equal(sent, 2);
});
test("cancel before admission sends nothing", async (t) => {
  let sent = 0;
  const c = fixture(t, "gemini-api", (s) => ({
    ...s,
    send(req) {
      sent++;
      return s.send(req);
    },
  })).chat;
  c.change(prompt(c));
  c.change({ revision: c.view().revision, action: "cancel" });
  await c.idle();
  assert.equal(sent, 0);
  assert.equal(c.view().reservedCents, 0);
  assert.equal(c.view().status, "cancelled");
});
test("report coverage advances when delivery finishes after the invoice second", async (t) => {
  const f = fixture(
    t,
    "xai-api",
    (s) => ({
      ...s,
      async send(req) {
        const response = await s.send(req);
        await wait(1120);
        return response;
      },
    }),
    { monthlyCents: 1, taskCents: 1, stopPercent: 99 },
  );
  const c = f.chat;
  await send(c);
  await wait(1100);
  await c.poll();
  assert.equal(c.view().reportStatus, "current");
  assert.equal(c.view().reservedCents, 0);
  const next = await f.reopen();
  await next.poll();
  assert.equal(next.view().reportStatus, "current");
  assert.equal(next.view().exhausted, true);
  assert.throws(() => next.change(prompt(next)));
});
test("a report rounded to zero never reopens a one-cent stop", async (t) => {
  const c = fixture(t, "openai-api", (s) => s, { monthlyCents: 1, taskCents: 1, stopPercent: 99 }).chat;
  await send(c);
  await wait(1100);
  await c.poll();
  assert.equal(c.view().reportedCents, 0);
  assert.equal(c.view().budgetCents, 1);
  assert.equal(c.view().exhausted, true);
  assert.throws(() => c.change(prompt(c)));
});
test("automatic correction cannot resume owner pause or bypass exhausted monthly allowance", async (t) => {
  let revision = 0;
  let amount = 1;
  const f = fixture(
    t,
    "deepseek-api",
    (s) => ({
      ...s,
      async collect(key) {
        const windows = await s.collect(key);
        for (const w of windows) {
          w.revision = revision;
          (w.data as { gross_usd: number }[]).at(-1)!.gross_usd = amount;
        }
        return windows;
      },
    }),
    { ...limits, monthlyCents: 25 },
  );
  const c = f.chat;
  await send(c);
  await wait(1050);
  await c.poll();
  assert.ok(c.view().discrepancy);
  assert.throws(() => c.change(prompt(c)));
  c.change({ revision: c.view().revision, action: "pause" });
  revision++;
  amount = 0.24;
  await c.poll();
  assert.equal(c.view().discrepancy, false);
  assert.equal(c.view().exhausted, true);
  assert.equal(c.view().ownerPaused, true);
  assert.throws(() => c.change({ action: "resume", revision: c.view().revision }));
  const next = await f.reopen();
  await next.poll();
  assert.equal(next.view().ownerPaused, true);
  assert.equal(next.view().budgetCents, 24);
  assert.throws(() => next.change(prompt(next)));
});
test("report coverage, currency, attribution and completeness are mandatory", () => {
  const account = "project";
  const start = Date.UTC(2025, 1, 1);
  const end = start + 86400000;
  const provider = "openai-api";
  const line = { project_id: account, amount: { currency: "usd", value: "0.038" } };
  const bucket = { start_time: start / 1000, end_time: end / 1000, results: [line] };
  const data = { has_more: false, data: [bucket] };
  const w: CostWindow = { provider, account, start, end, complete: true, revision: 0, data };
  assert.equal(providerStatement(provider, account, w).cents, 4);
  for (const change of [
    { complete: false },
    { start: start + 1000 },
    { account: "wrong" },
    { data: { ...data, has_more: true } },
    { data: { ...data, data: [] } },
    { data: { ...data, data: [{ ...bucket, results: [{ ...line, amount: { currency: "EUR", value: 2 } }] }] } },
  ]) {
    assert.throws(() => providerStatement(provider, account, { ...w, ...change }));
  }
  assert.equal(new URL(costRequest(w, "synthetic-key").url).searchParams.get("project_ids"), account);
  assert.throws(() => costRequest({ ...w, provider: "deepseek-api" }, "synthetic-key"));
});
test("collectors request only scoped cost data and reject missing or incomplete exports", async () => {
  const start = Date.UTC(2025, 1, 1);
  const scope = { account: "team_01", start, end: start + 86400000 };
  const key = "synthetic-collector";
  for (const provider of ["openai-api", "xai-api", "gemini-api", "deepseek-api"] as const) {
    const window = { provider, ...scope };
    const source = {
      async request(q: Request) {
        assert.equal(q.headers.get("authorization"), "Bearer " + key);
        assert.equal(q.redirect, "error");
        const u = new URL(q.url);
        if (provider === "openai-api") {
          assert.equal(q.method, "GET");
          assert.equal(u.pathname, "/v1/organization/costs");
          assert.equal(u.searchParams.get("project_ids"), scope.account);
        } else {
          assert.equal(provider, "xai-api");
          assert.equal(q.method, "POST");
          assert.equal(u.pathname, "/v1/billing/teams/team_01/usage");
          const { analyticsRequest: r } = await q.json();
          assert.equal(r.values[0].name, "usd");
          assert.equal(r.timeRange.endTime, "2025-02-02 00:00:00");
        }
        return Response.json({}, { status: 403 });
      },
      async readExport() {
        return { ...window, account: "other", revision: 0, complete: true, data: [] };
      },
    };
    await assert.rejects(collectWindow(window, 0, key, source), /comparable provider/);
  }
});
