import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cachePath, component, desktopGrokQuotas, grokBuildAllowance } from "../src/agents/grok-bot.ts";
import type { NativeReleaseView } from "../src/api-types.ts";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openDb } from "../src/db.ts";
import { agentUsage } from "../src/agent-usage.ts";
import { stats } from "../src/stats.ts";
import { supervisedGrokSession } from "../src/messaging/integrations/grok-acp.ts";

const model = "grok-4.7";
const sessionId = "private-native-id";
const usage = { inputTokens: 20, outputTokens: 10, reasoningTokens: 3, cacheReadTokens: 5, cacheCreationTokens: 2, modelCalls: 2 };

async function fixture(t: TestContext) {
  const db = openDb(":memory:");
  const input = new PassThrough(),
    output = new PassThrough();
  const personal = {
    email: null,
    auth_mode: "Oidc",
    team_id: null,
    is_team_principal: false,
    is_organization_principal: false,
    team_name: null,
    is_zdr: false,
    team_role: null,
    coding_data_retention_opt_out: true,
    can_administer_team: null,
    coding_data_team: null,
    show_resolved_model: null,
    gate: null,
    subscription_tier: null,
    feedback_trace_offer: false,
    backend_billed: true,
  };
  let promptId = "",
    request = 0;
  const send = (frame: object) => output.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  input.on("data", (chunk) => {
    const { id, method, params } = JSON.parse(chunk.toString());
    if (method === "session/prompt") {
      promptId = params._meta.promptId;
      request = id;
    } else
      send({
        id,
        result:
          method === "initialize"
            ? { protocolVersion: 1, authMethods: [{ id: "cached_token" }] }
            : method === "authenticate"
              ? { _meta: personal }
              : { sessionId, cwd: process.cwd(), models: { currentModelId: model } },
      });
  });
  const session = await supervisedGrokSession({
    db,
    input,
    output,
    workspace: process.cwd(),
    expectedModel: model,
    conversation: "owner",
    signIn: "cursor",
    signal: new AbortController().signal,
    disconnected: () => {},
    supervised: () => true,
  });
  t.after(() => {
    session.close();
    db.close();
  });
  const current = () => session.integration.workbench!.list!(1)[0];
  return {
    db,
    current,
    async ask() {
      const before = promptId;
      await session.integration.replies!.send(current().sessionId, "private question");
      assert.notEqual(before, promptId);
      return promptId;
    },
    notify(id: string, data: object = usage, extra: object = {}, method = "_x.ai/session_notification") {
      send({ method, params: { sessionId, update: { sessionUpdate: "turn_completed", prompt_id: id, usage: data }, ...extra } });
    },
    end(meta: object = {}) {
      send({ id: request, result: { stopReason: "end_turn", _meta: meta } });
    },
    events: () => db.prepare("SELECT * FROM events ORDER BY model").all(),
  };
}

test("Cursor Build persists prompt totals once across notification, result and late duplicate alongside separate CLI history", async (t) => {
  const f = await fixture(t);
  f.db.exec("INSERT INTO events VALUES ('grok:old','grok:old','grok','grok-4.7',1,100,10,0,0,0)");
  const id = await f.ask();
  f.notify(id);
  f.notify(id);
  f.end({ usage });
  await setImmediate();
  f.notify(id);
  const edges = [0, Date.now() + 1];
  const rows = agentUsage(f.db, edges, false).models;
  assert.deepEqual(
    rows.find((r) => r.agent === "grok-acp"),
    { agent: "grok-acp", model, period: 0, requests: null, input: 20, output: 10, origin: "grok-acp" },
  );
  assert.equal(rows.find((r) => r.agent === "grok")?.input, 100);
  const report = stats(f.db, edges);
  assert.equal(report.rows.length, 2);
  for (const secret of [sessionId, "private question", id, f.current().sessionId]) assert.ok(!JSON.stringify(report).includes(secret));
  assert.deepEqual(f.current().tokens, { input: 13, output: 10, reasoning: 3, cacheRead: 5, cacheWrite: 2, total: 30, calls: 2 });
});

test("prompt-bound result and delayed notification each have one chance to report even across the next prompt", async (t) => {
  const f = await fixture(t);
  const first = await f.ask();
  f.end();
  await setImmediate();
  const second = await f.ask();
  f.notify(first, usage, {}, "_x.ai/session/update");
  f.notify(first);
  f.end({ promptId: second, usage: { inputTokens: 30, outputTokens: 5 } });
  await setImmediate();
  f.notify(second);
  assert.equal(f.events().length, 2);
  assert.equal(f.current().tokens.total, 65);
  assert.equal(f.current().tokens.calls, 2);
  const third = await f.ask();
  f.end();
  f.notify(third);
  await setImmediate();
  assert.equal(f.current().tokens.total, 95);
});

test("ACP recording accepts the host cachedReadTokens shape used by usage.json", async (t) => {
  const f = await fixture(t);
  const id = await f.ask();
  f.notify(id, {
    inputTokens: 41170,
    outputTokens: 768,
    cachedReadTokens: 29440,
    cacheCreationTokens: 0,
    reasoningTokens: 587,
    modelCalls: 3,
  });
  f.end();
  await setImmediate();
  assert.equal(f.events().length, 1);
  assert.equal(f.events()[0].agent, "grok-acp");
  assert.equal(f.events()[0].input, 11730);
  assert.equal(f.events()[0].cache_read, 29440);
  assert.equal(f.current().tokens.total, 41938);
});

test("replay, cross-session, mismatched and malformed usage do not consume a prompt", async (t) => {
  const f = await fixture(t);
  const id = await f.ask();
  f.notify("other");
  f.notify(id, usage, { sessionId: "other" });
  f.notify(id, usage, { _meta: { promptId: "other" } });
  f.notify(id, usage, { _meta: { isReplay: true } });
  f.notify(id, usage, { update: { sessionUpdate: "turn_completed", prompt_id: id, usage, _meta: { isReplay: true } } });
  for (const sessionUpdate of ["usage_update", "response_completed"]) f.notify(id, usage, { update: { sessionUpdate, prompt_id: id, usage } });
  for (const bad of [
    { reasoningTokens: 11 },
    { cacheReadTokens: 19 },
    { cachedReadTokens: 2 },
    { outputTokens: -1 },
    { inputTokens: 1.1 },
    { modelCalls: null },
    { inputTokens: Number.MAX_SAFE_INTEGER },
  ])
    f.notify(id, { ...usage, ...bad });
  f.end({ promptId: "other", usage });
  await setImmediate();
  assert.equal(f.events().length, 0);
  f.notify(id, usage, {}, "session/update");
  assert.equal(f.events().length, 1);
});

test("a model split is atomic and must reconcile with the prompt including cached tokens", async (t) => {
  const f = await fixture(t);
  const a = { ...usage, inputTokens: 15, outputTokens: 6 };
  const b = { inputTokens: 5, outputTokens: 4 };
  const split = { ...usage, modelUsage: { "grok-4.7": a, "composer-2.5": b } };
  f.notify(await f.ask(), split);
  f.end({ usage });
  await setImmediate();
  assert.deepEqual(
    f.events().map((e) => [e.model, e.input, e.output, e.cache_read, e.cache_write]),
    [
      ["composer-2.5", 5, 4, 0, 0],
      ["grok-4.7", 8, 6, 5, 2],
    ],
  );
  f.notify(await f.ask(), { ...usage, modelUsage: { "grok-4.7": a } });
  assert.equal(f.events().length, 3);
  assert.equal(f.events()[0].model, "Unknown");
  f.end();
  await setImmediate();
  f.db.exec("CREATE TRIGGER fail_usage BEFORE INSERT ON events WHEN NEW.model='composer-2.5' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  f.notify(await f.ask(), split);
  f.end();
  await setImmediate();
  assert.equal(f.events().length, 3);
  assert.equal(f.current().tokens.total, 90);
  assert.equal(f.current().reachable, true);
});

test("only a current shared personal plan for the reviewed Cursor account can supply Build allowance", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-build-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const account = "auth0|example";
  const choice = {
    account,
    tenant: "personal",
    id: "a",
    mode: "owner",
    qualified: true,
    expires: now + 60000,
    version: "2.0.15",
    model,
    workspace: "example",
    build: "build",
    installation: "example",
  } as const;
  const view: NativeReleaseView = { provider: "Grok Build", revision: "1", selected: null, choices: [choice] };
  const put = (key: string, schemaVersion: number, value: unknown) =>
    writeFileSync(cachePath(dir, key), JSON.stringify(key) + "\n" + JSON.stringify({ schemaVersion, value }));
  const slot = "sand.client.slice.client-meta.account-slot";
  const reading = (fields: object = {}, extra: object = {}, readAtMs = now - 1000) =>
    put("sand.client.slice.account." + component(account) + ".weekly-usage.cache", 3, {
      kind: "present",
      selectedTeamId: null,
      expiresAtMs: now + 90000,
      reading: {
        readAtMs,
        usage: {
          isTeamSeat: false,
          isSandTrial: false,
          hasNonZeroIncludedLimit: true,
          unifiedPlanName: "Premium",
          percentUsed: 0,
          nextResetMs: now + 86400000,
          ...fields,
        },
      },
      ...extra,
    });
  const read = (changes: Partial<NativeReleaseView> = {}) => grokBuildAllowance({ ...view, ...changes }, dir);
  put(slot, 1, account);
  assert.equal(read(), undefined);
  const cli = { agent: "grok", source: "CLI", error: "sign-in unavailable", windows: [], observedAt: null };
  const saved = [cli, { ...cli, agent: "grok-bot", source: "cache", error: "previous failure" }];
  const desktop = (changes: Partial<NativeReleaseView> = {}) => desktopGrokQuotas(saved, { ...view, ...changes }, dir);
  assert.equal(desktop()[1].windows.length, 0);
  const old = now - 27 * 3600_000;
  reading({}, { expiresAtMs: now - 60_000 }, old);
  const [other, bot, cursor] = desktop();
  assert.equal(other, cli);
  for (const row of [bot, cursor]) {
    assert.equal(row.error, undefined);
    assert.equal(row.observedAt, old);
    assert.equal(row.lastUsedPercent, 0);
    assert.deepEqual(row.windows, []);
    assert.match(row.notice!, /Open Grok Bot/);
  }
  assert.deepEqual(desktop(), [other, bot, cursor]);
  // A new observation wins immediately, without mutating the paced service or retrying the CLI.
  reading({ percentUsed: 1 });
  for (const row of desktop().slice(1)) {
    assert.equal(row.windows[0].usedPercent, 1);
    assert.equal(row.observedAt, now - 1000);
    assert.equal(row.error, undefined);
    assert.equal(row.lastUsedPercent, undefined);
  }
  assert.equal(saved[1].error, "previous failure");
  assert.equal(desktop({ choices: [] }).length, 2);
  assert.equal(desktop({ choices: [{ ...choice, qualified: false }] }).length, 2);
  assert.deepEqual(
    desktopGrokQuotas([], view, dir).map((q) => q.agent),
    ["grok-acp"],
  );
  put(slot, 1, null);
  assert.deepEqual(desktop(), [cli]);
  put(slot, 1, account);
  for (const percentUsed of [undefined, -1, 101, "0"]) {
    reading({ percentUsed });
    assert.equal(desktop().length, 2);
    assert.deepEqual(desktop()[1].windows, []);
    assert.equal(desktop()[1].lastUsedPercent, undefined);
  }
  reading();
  assert.deepEqual(read(), { observedAt: now - 1000, validUntil: choice.expires, historyUntil: choice.expires, resetAt: now + 86400000, usedPercent: 0 });
  const choices = [choice, { ...choice, id: "b", account: "other|example" }];
  assert.equal(read({ choices }), undefined);
  assert.ok(read({ choices, selected: "a" }));
  assert.equal(read({ choices, selected: "b" }), undefined);
  assert.equal(read({ error: "changed" }), undefined);
  for (const bad of [{ tenant: "company" }, { mode: undefined }, { qualified: false }, { expires: now - 1 }])
    assert.equal(read({ choices: [{ ...choice, ...bad }] }), undefined);
  put(slot, 1, "other|example");
  assert.equal(read(), undefined);
  put(slot, 1, account);
  for (const bad of [
    { percentUsed: undefined },
    { percentUsed: "10" },
    { percentUsed: 101 },
    { nextResetMs: now - 2000 },
    { nextResetMs: now + 30 * 86400000 },
    { unifiedPlanName: undefined, grokPlanLabel: "Premium" },
    { unifiedPlanName: "Pro" },
    { isSandTrial: true },
    { isTeamSeat: true },
    { readForTeamId: "x" },
    { hasNonZeroIncludedLimit: false },
  ]) {
    reading(bad);
    assert.equal(read(), undefined);
  }
  for (const extra of [{ selectedTeamId: "team" }, { kind: "missing" }, { expiresAtMs: now - 2000 }]) {
    reading({}, extra);
    assert.equal(read(), undefined);
  }
  for (const time of [0, now + 60000]) {
    reading({}, {}, time);
    assert.equal(read(), undefined);
  }
  for (const expiry of [now - 1, now + 3600000]) {
    reading({ percentUsed: 1, nextResetMs: now - 60_000 }, { expiresAtMs: expiry }, now - 27 * 3600000);
    const historical = read()!;
    assert.equal(historical.usedPercent, 1);
    assert.ok(historical.validUntil < now);
    assert.equal(historical.historyUntil, choice.expires);
    assert.equal(read({ choices: [{ ...choice, qualified: false }] }), undefined);
    assert.equal(read({ choices: [{ ...choice, expires: now - 1 }] }), undefined);
    put(slot, 1, "other|example");
    assert.equal(read(), undefined);
    put(slot, 1, account);
  }
});
