import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { windowsAccounts } from "../src/api-routes/accounts.ts";
import { claudeTrial } from "../src/api-routes/claude-trial.ts";
import { samples, challengePrompt } from "../src/api-routes/workbench.ts";
import { gatewayScope } from "../src/billing-statements.ts";
import { attemptFor } from "../src/api-routes/metered-http.ts";
import { sonnetTariff } from "../src/api-routes/pricing.ts";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../src/db.ts";
import { Registry } from "../src/registry/registry.ts";
import { syntheticAccounts } from "../src/api-routes/accounts.ts";
import { claudeRuntime } from "../src/api-routes/claude-runtime.ts";
import { claudeOperation, model, previewTool } from "../src/api-routes/claude-messages.ts";
import { providerFixture } from "../experiments/api-route-offline/provider.ts";
import { Billing } from "../src/billing.ts";
import { BillingRequests, requestFingerprint } from "../src/billing-requests.ts";

type Options = Parameters<typeof claudeRuntime>[0];
test("supervised desktop verifies a key separately, sends only one approved greeting and keeps the hold across reopen", {
  skip: process.platform !== "win32",
}, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-supervised-test-")));
  const file = join(root, "test.sqlite");
  const store = windowsAccounts(root);
  const secret = "sk-ant-synthetic-" + randomUUID() + ".abc_+==";
  const provider = providerFixture();
  let reads = 0,
    calls = 0;
  let db = openDb(file);
  let failStartup = true;
  const target = "wrkspc_Synthetic01";
  let workspace: string | null = null;
  let failCheck: number | "network" | undefined;
  const client = {
    identity: "synthetic-verified",
    current: () => true,
    run: async (input: Parameters<Options["run"]>[0]) => {
      if (failStartup) throw Error("Client exited before opening the gateway");
      assert.notEqual(input.key, secret);
      assert.equal(input.prompt, samples.hello);
      input.onInit?.();
      assert.equal(await post(input.url, input.key), 200);
      input.onText("Hello.");
      return { sessionId: "verified" };
    },
  };
  const setup = () =>
    claudeTrial(db, store, client, async (request) => {
      assert.equal(request.redirect, "error");
      assert.equal(request.headers.get("anthropic-workspace-id"), workspace);
      if (request.method === "GET") {
        reads++;
        assert.equal(request.url, "https://api.anthropic.com/v1/models/" + model);
        if (failCheck === "network") throw Error(secret);
        if (failCheck) return Response.json({ error: { message: secret } }, { status: failCheck });
        if (request.headers.get("x-api-key") !== secret) return Response.json({ type: "model", id: "different" });
        return Response.json({ type: "model", id: model });
      }
      calls++;
      assert.equal(request.headers.get("x-api-key"), secret);
      assert.equal(db.isTransaction, false);
      const check = openDb(file);
      try {
        assert.equal(check.prepare("SELECT COUNT(*) AS n FROM billing_request_holds WHERE state='held'").get()?.n, 1);
      } finally {
        check.close();
      }
      assert.deepEqual(await request.clone().json(), {
        model,
        stream: true,
        max_tokens: 128,
        service_tier: "standard_only",
        messages: [{ role: "user", content: samples.hello }],
      });
      request.headers.set("x-api-key", provider.inference);
      return provider.stream(request, "hello", 0);
    });
  let trial = setup();
  t.after(async () => {
    await trial.close();
    store.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const revision = () => trial.view().revision;
  const send = () => ({ action: "send" as const, sample: "hello" as const, revision: revision() });
  await assert.rejects(trial.change(send()));
  const otherCredentials = ["admin", "oat", "ort", "sid"].map((kind) => "sk-ant-" + kind + "01-" + randomUUID());
  for (const key of [...otherCredentials, "sk-ant-", "sk-ant-a b", "sk-ant-a\nb", "sk-ant-a\u0000b", "sk-ant-" + "x".repeat(4090)]) {
    await assert.rejects(trial.change({ action: "save", revision: revision(), key }));
    assert.match(trial.view().verificationIssue ?? "", /Developer API key/);
  }
  await assert.rejects(trial.change({ action: "save", revision: revision(), key: secret, workspace: secret }));
  assert.match(trial.view().verificationIssue ?? "", /workspace ID/);
  assert.equal(reads, 0);
  for (const status of [400, 401, 402, 403, 404, 429, 500, 529, "network"] as const) {
    failCheck = status;
    await assert.rejects(trial.change({ action: "save", revision: revision(), key: secret }));
    assert.ok(trial.view().verificationIssue?.includes(status === "network" ? "connect securely" : String(status)));
    assert.ok(!JSON.stringify(trial.view()).includes(secret));
    assert.equal(store.list().length, 0);
    assert.equal(calls, 0);
  }
  failCheck = undefined;
  const beforeLegacy = reads;
  await assert.rejects(trial.change({ action: "save", revision: revision(), key: "sk-ant-api-" + randomUUID() }));
  assert.equal(reads, beforeLegacy + 1);
  assert.match(trial.view().verificationIssue ?? "", /did not confirm/);
  assert.equal(store.list().length, 0);
  const checked = await trial.change({ action: "save", revision: revision(), key: secret });
  assert.equal(checked.trial?.checked, true);
  assert.equal(checked.verificationIssue, undefined);
  assert.equal(JSON.stringify(checked).includes(secret), false);
  for (const replacement of ["bad", "sk-ant-api-" + randomUUID()]) {
    const stale = send();
    await assert.rejects(trial.change({ action: "save", revision: revision(), key: replacement }));
    assert.notEqual(revision(), stale.revision);
    assert.deepEqual(trial.view().trial, { saved: true, checked: false, used: false });
    assert.equal(store.list()[0].enabled, false);
    await assert.rejects(trial.change(stale));
    await assert.rejects(trial.change(send()));
    await trial.change({ action: "check", revision: revision() });
    await assert.rejects(trial.change(stale));
    assert.ok(trial.view().trial?.checked);
  }
  await trial.change({ action: "pause", revision: revision() });
  await trial.close();
  db.close();
  db = openDb(file);
  trial = setup();
  await assert.rejects(trial.change(send()));
  failCheck = 403;
  await assert.rejects(trial.change({ action: "check", revision: revision() }));
  assert.match(trial.view().verificationIssue ?? "", /403/);
  assert.equal(trial.view().trial?.checked, false);
  failCheck = undefined;
  workspace = target;
  await trial.change({ action: "check", revision: revision(), workspace: target });
  assert.equal(trial.view().trial?.workspace, target);
  assert.equal(trial.view().verificationIssue, undefined);
  assert.ok(trial.view().ownerPaused);
  await assert.rejects(trial.change(send()));
  await trial.change({ action: "resume", revision: revision() });
  await assert.rejects(trial.change({ ...send(), workspace: "wrkspc_Different" } as ReturnType<typeof send>));
  await assert.rejects(trial.change({ ...send(), sample: "tool" }));
  assert.equal(calls, 0);
  const lost = send();
  await trial.change(lost);
  for (let n = 0; n < 300 && trial.view().status === "running"; n++) await wait(40);
  assert.equal(trial.view().status, "failed");
  assert.equal(trial.view().reservedCents, 0);
  assert.equal(trial.view().trial?.used, false);
  assert.equal(calls, 0);
  await assert.rejects(trial.change(lost));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE outcome='unsent'").get()?.n, 1);
  failStartup = false;
  const first = send();
  await trial.change(first);
  await assert.rejects(trial.change(first));
  for (let n = 0; n < 300 && trial.view().status === "running"; n++) await wait(40);
  assert.equal(calls, 1);
  const final = trial.view();
  assert.equal(final.status, "completed");
  assert.equal(final.estimatedMicros, 19995);
  assert.equal(final.reservedCents, 0);
  assert.equal(final.reportedCents, null);
  assert.ok(final.blocked);
  await assert.rejects(trial.change(send()));
  await trial.change({ action: "remove", revision: revision() });
  assert.equal(store.list().length, 0);
  await trial.close();
  db.close();
  db = openDb(file);
  trial = setup();
  assert.ok(trial.view().trial?.used);
  await assert.rejects(trial.change({ action: "save", revision: revision(), key: secret }));
  assert.equal(calls, 1);
});
test("supervised restart retires only stopped, unsent tasks and never a committed hold", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-unsent-test-")));
  const file = join(root, "test.sqlite");
  const store = windowsAccounts(root);
  let db = openDb(file);
  t.after(() => {
    store.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const id of ["unsent", "uncertain", "unpriced"]) {
    db.prepare(`INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed,request_metered)
        VALUES(?,'claude-agent','claude-agent','api',?,'monitored',4,3,?,?,1)`).run(id, new Date().toISOString().slice(0, 7), Date.now(), Date.now());
    if (id !== "unpriced") db.prepare("INSERT INTO billing_gateway_prompts(task,scope,tariff) VALUES(?,?,?)").run(id, "test", sonnetTariff);
  }
  db.prepare("INSERT INTO billing_request_holds(task,attempt,fingerprint,ceiling,opened,state) VALUES('uncertain','a','b',3,?,'held')").run(Date.now());
  db.close();
  db = openDb(file);
  const trial = claudeTrial(db, store, { identity: "test", current: () => true, run: async () => assert.fail() }, async () => assert.fail());
  const charge = (id: string) => db.prepare("SELECT charged FROM billing_tasks WHERE id=?").get(id)?.charged;
  assert.equal(charge("unsent"), 0);
  assert.equal(charge("uncertain"), null);
  assert.equal(charge("unpriced"), null);
  assert.equal(trial.view().reservedCents, 8);
  assert.equal(trial.view().estimatedMicros, 0);
  assert.equal(trial.view().budgetCents, 0);
  assert.ok(trial.view().blocked);
  assert.ok(trial.view().trial?.used);
  await trial.close();
});

test("only text and the empty-input fixture tool receive the text allowance", () => {
  const call = { type: "tool_use", name: previewTool, input: {}, id: "t" };
  const quote = (content: unknown, history: unknown[] = []) =>
    claudeOperation("/v1/messages", JSON.stringify({ model, stream: true, messages: [...history, { role: "user", content }] }), {
      send: () => assert.fail("No dispatch"),
    });
  const history = [{ role: "assistant", content: [call] }];
  const result = (block: unknown) => [{ type: "tool_result", tool_use_id: "t", content: [block] }];
  const text = { type: "text", text: "hello" };
  assert.equal(quote(result(text), history).ceiling, 3);
  for (const block of [
    { type: "image", source: { type: "file", file_id: "fixture-only" } },
    { type: "document", source: { type: "file", file_id: "fixture-only" } },
    { ...text, source: { file_id: "fixture-only" } },
    { type: "tool_result", content: [text], tool_use_id: "t" },
    { type: "text", text: { file_id: "fixture-only" } },
  ]) {
    assert.throws(() => quote([block]));
    assert.throws(() => quote(result(block), history));
  }
  assert.throws(() => quote(result(text), [{ role: "assistant", content: [{ ...call, input: { file_id: "fixture-only" } }] }]));
  assert.throws(() => quote("a".repeat(8100)));
});
function fixture(t: TestContext, run: Options["run"], mutate?: (s: string) => string) {
  const db = openDb(":memory:");
  const store = syntheticAccounts(),
    provider = providerFixture();
  const account = store.enable(store.add({ provider: "claude-agent", label: "Sample", inference: provider.inference, reporting: provider.reporting }).id);
  const registry = new Registry(db);
  const authority = { kind: "route", subject: "claude-agent-qualification", field: "entitlement", scope: { account: account.id } };
  const grant = (value: boolean) => {
    registry.observe({ ...authority, value, source: { kind: "reader", id: "sample" } });
    registry.promote("sample");
  };
  grant(true);
  let served = 0;
  const options: Options = {
    db,
    store,
    account,
    identity: "test",
    current: () => true,
    run(input) {
      input.onInit?.();
      return run(input);
    },
    async stream(request, sample, index) {
      assert.equal(db.isTransaction, false);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM billing_request_holds WHERE state='held'").get()?.n, 1);
      assert.equal(request.headers.get("x-api-key"), provider.inference);
      served++;
      const stream = await provider.stream(request, sample, index);
      if (!mutate) return stream;
      const text = mutate(await stream.text());
      return new Response(text, { headers: stream.headers });
    },
    async read() {
      return [];
    },
  };
  const runtime = claudeRuntime(options);
  t.after(async () => {
    await runtime.close();
    store.close();
    db.close();
  });
  function change(action: string, fields = {}) {
    runtime.change({ action, ...fields, revision: runtime.view().revision });
  }
  async function finish() {
    const end = Date.now() + 5000;
    while (["running", "approval"].includes(runtime.view().status)) {
      assert.ok(Date.now() < end);
      await wait(10);
    }
    return runtime.view();
  }
  return { db, account, grant, runtime, options, provider, change, finish, served: () => served };
}
async function post(url: string, key: string, name = model, path = "/v1/messages") {
  const response = await fetch(url + path, {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({ model: name, messages: [{ role: "user", content: "sample" }], stream: true }),
  });
  await response.text();
  return response.status;
}
const run: Options["run"] = async ({ url, key }) => {
  await post(url, key);
  return { sessionId: "test" };
};

test("the SDK gateway checks the committed hold, only admits one copy, and ignores client-side cost claims", async (t) => {
  let refused = false;
  const f = fixture(t, async ({ url, key }) => {
    assert.equal(await post(url, "wrong"), 403);
    assert.equal(await post(url, key), 200);
    refused = (await post(url, key)) !== 200;
    return { sessionId: "test" };
  });
  const revision = f.runtime.view().revision;
  assert.throws(() => f.change("send", { sample: "hello", cents: 0 }));
  f.change("send", { sample: "hello" });
  assert.throws(() => f.runtime.change({ revision, action: "send", sample: "hello" }));
  const v = await f.finish();
  assert.ok(refused);
  assert.equal(f.served(), 1);
  assert.equal(v.requests, 1);
  assert.ok(v.blocked);
  assert.doesNotMatch(JSON.stringify(v), /synthetic-/);
});

test("Claude estimates from the final measured output without requiring a redundant initial count", async (t) => {
  let changed = false;
  const f = fixture(t, run, (s) => {
    const result = s.replace('"output_tokens":0,', "");
    changed = result !== s;
    return result;
  });
  f.change("send", { sample: "hello" });
  const v = await f.finish();
  assert.ok(changed);
  assert.equal(v.status, "completed");
  assert.equal(v.estimatedMicros, 19995);
  assert.equal(v.budgetCents, 3);
  assert.equal(v.reservedCents, 0);
  assert.equal(v.reportedCents, null);
});

for (const [input, output] of [
  [0, 0],
  [12, 0],
  [0, 10],
  [12, 129],
]) {
  test("Claude rejects impossible final usage without initial output · " + input + "/" + output, async (t) => {
    const f = fixture(t, run, (s) =>
      s
        .replace('"output_tokens":0,', "")
        .replace('"input_tokens":6500', '"input_tokens":' + input)
        .replace('"output_tokens":33', '"output_tokens":' + output),
    );
    f.change("send", { sample: "hello" });
    const v = await f.finish();
    assert.equal(v.reservedCents, 10);
    assert.equal(v.estimatedMicros, 0);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM billing_gateway_usage").get()?.n, 0);
    assert.ok(v.blocked);
  });
}

test("text streams accept empty optional metadata, including compact SSE field separators", async (t) => {
  const f = fixture(t, run, (s) => s.replaceAll("event: ", "event:").replaceAll("data: ", "data:").replace('"citations":null', '"citations":[]'));
  f.change("send", { sample: "hello" });
  const v = await f.finish();
  assert.equal(v.status, "completed");
  assert.equal(v.estimatedMicros, 19995);
  assert.equal(v.reservedCents, 0);
  assert.equal(v.requests, 1);
});

for (const pauseAt of ["before dispatch", "after lost reply"] as const)
  test("analysis requires a greeting and preserves the approved limit on pause " + pauseAt, { skip: process.platform !== "win32" }, async (t) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-analysis-pause-")));
    const file = join(root, "test.sqlite");
    let db = openDb(file);
    const store = windowsAccounts(root);
    const key = "sk-ant-synthetic-" + randomUUID();
    let lookups = 0,
      posts = 0;
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const open = (analysis: boolean) =>
      claudeTrial(
        db,
        store,
        {
          identity: "test",
          current: () => true,
          run: async (input) => {
            input.onInit?.();
            if (input.prompt === samples.analysis && pauseAt === "before dispatch") {
              ready.resolve();
              await release.promise;
            }
            await post(input.url, input.key);
            throw Error("No response");
          },
        },
        async (request) => {
          if (request.method === "GET") {
            lookups++;
            return Response.json({ type: "model", id: model });
          }
          posts++;
          throw Error("Lost response");
        },
        analysis,
      );
    let trial = open(false);
    t.after(async () => {
      release.resolve();
      await trial.close();
      store.close();
      db.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const reopen = async (analysis: boolean) => {
      await trial.close();
      db.close();
      db = openDb(file);
      trial = open(analysis);
    };
    const revision = () => trial.view().revision;
    const send = (sample: "hello" | "analysis") => trial.change({ action: "send", sample, revision: revision() });
    const check = () => trial.change({ action: "check", revision: revision() });
    const finish = async () => {
      for (let n = 0; n < 300 && trial.view().status === "running"; n++) await wait(40);
      assert.notEqual(trial.view().status, "running");
    };
    await trial.change({ action: "save", key, revision: revision() });
    await reopen(true);
    assert.equal(trial.view().requests, 0);
    assert.ok(trial.view().trial?.analysisUnavailable);
    await assert.rejects(check());
    await assert.rejects(trial.change({ action: "save", key, revision: revision() }));
    assert.equal(trial.view().trial?.checked, false);
    assert.ok(trial.view().blocked);
    await assert.rejects(send("hello"));
    await assert.rejects(send("analysis"));
    assert.equal(lookups, 1);
    assert.equal(posts, 0);
    await reopen(false);
    await check();
    await send("hello");
    await finish();
    await reopen(true);
    await check();
    await send("analysis");
    if (pauseAt === "before dispatch") await ready.promise;
    else await finish();
    await trial.change({ action: "pause", revision: revision() });
    release.resolve();
    await finish();
    for (let pass = 0; pass < 2; pass++) {
      const state = trial.view();
      assert.ok(state.ownerPaused && state.blocked);
      assert.equal(state.stopCents, 8);
      assert.equal(state.reservedCents, pauseAt === "before dispatch" ? 4 : 8);
      assert.equal(state.requests, pauseAt === "before dispatch" ? 1 : 2);
      await assert.rejects(trial.change({ action: "resume", revision: revision() }));
      await assert.rejects(send("analysis"));
      if (!pass) await reopen(true);
    }
    assert.equal(posts, pauseAt === "before dispatch" ? 1 : 2);
  });

for (const scenario of ["streaming", "stalled", "changed before dispatch", "short first gap"])
  test("one owner-written prompt with two protected holds · " + scenario, {
    skip: process.platform !== "win32",
    timeout: 40000,
  }, async (t) => {
    const silent = scenario === "stalled";
    const changed = scenario === "changed before dispatch";
    const boundary = scenario === "short first gap";
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-owner-prompt-")));
    const db = openDb(join(root, "test.sqlite"));
    const store = windowsAccounts(root);
    const account = store.enable(store.add({ provider: "claude-agent", label: "Fixture", inference: "sk-ant-synthetic-" + randomUUID() }).id);
    const billing = new Billing(db);
    const routes = [{ id: "claude-agent" }];
    assert.equal(
      billing.change(
        { kind: "user" },
        {
          provider: account.provider,
          revision: billing.view(routes).revision,
          rule: { mode: "monitored", sources: ["api"], taskCents: 4, monthlyCents: 10, stopPercent: 80 },
          acceptOvershoot: true,
        },
        routes,
      ),
      undefined,
    );
    for (const sample of ["hello", "analysis"] as const) {
      const op = claudeOperation("/v1/messages", JSON.stringify({ model, stream: true, messages: [{ role: "user", content: samples[sample] }] }), {
        supervised: sample,
        send: async () => assert.fail(),
      });
      const id = requestFingerprint(attemptFor(op.identity));
      const now = Date.now() - 50000;
      db.prepare(`INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed,request_metered,stopping,estimate)
      VALUES(?,'claude-agent','claude-agent','api',?,'monitored',4,3,?,?,1,1,?)`).run(
        sample,
        billing.view(routes).month,
        now,
        now,
        Number(sample === "analysis"),
      );
      db.prepare("INSERT INTO billing_gateway_prompts(task,scope,tariff) VALUES(?,?,?)").run(sample, gatewayScope(account.provider, account.id), sonnetTariff);
      db.prepare("INSERT INTO billing_request_holds(task,attempt,fingerprint,ceiling,opened,state) VALUES(?,?,?,3,?,'unresolved')").run(sample, id, id, now);
      if (sample === "analysis") {
        db.exec("UPDATE billing_request_holds SET state='reported',receipt='fixture',evidence='fixture',cents=1 WHERE task='analysis'");
        db.prepare("INSERT INTO billing_gateway_usage(task,attempt,input,output,micros) VALUES('analysis',?,132,512,8076)").run(id);
      }
    }
    const previous = () => db.prepare("SELECT * FROM billing_request_holds WHERE task IN ('analysis','hello') ORDER BY task").all();
    const before = previous();
    const question = challengePrompt + " Explain the result.";
    let arrivals = 0;
    if (boundary) {
      const progress = BillingRequests.prototype.streamProgress;
      let start = 0;
      t.mock.method(BillingRequests.prototype, "streamProgress", function (this: BillingRequests, task: string) {
        if (!arrivals) start = Date.now();
        const now = start + [0, 401, 10099][Math.min(2, arrivals++)];
        const clock = t.mock.method(Date, "now", () => now);
        try {
          progress.call(this, task);
          assert.ok(this.streamFresh(task, this.snapshot(task).oldest));
        } finally {
          clock.mock.restore();
        }
      });
    }
    let posts = 0;
    const fixture = providerFixture();
    const open = () =>
      claudeTrial(
        db,
        store,
        {
          identity: "synthetic",
          current: () => true,
          run: async (input) => {
            assert.equal(input.prompt, question);
            input.onInit?.();
            if (changed) db.exec("UPDATE billing_gateway_usage SET output=1 WHERE task='analysis'");
            await post(input.url, input.key);
            if (!silent) {
              assert.equal(await post(input.url, input.key), 400);
              input.onText("Sample answer");
            }
            return { sessionId: "synthetic" };
          },
        },
        async (request) => {
          if (request.method === "GET") return Response.json({ type: "model", id: model });
          posts++;
          assert.deepEqual(await request.json(), {
            model,
            messages: [{ role: "user", content: question }],
            max_tokens: 2048,
            stream: true,
            service_tier: "standard_only",
          });
          const row = billing.view(routes).providers[0];
          assert.equal(row.reserved, 14);
          assert.equal(row.override?.monthlyCents, 100);
          const reply = await fixture.stream(
            new Request(request.url, {
              method: "POST",
              redirect: "error",
              headers: { "x-api-key": fixture.inference },
              body: JSON.stringify({ messages: [], max_tokens: 128, service_tier: "standard_only" }),
            }),
            "hello",
            0,
          );
          const frames = (await reply.text()).split(/(?=event: )/);
          return new Response(
            new ReadableStream({
              async start(c) {
                try {
                  for (const frame of frames) {
                    if (!boundary && frame.startsWith("event: content_block_delta")) await wait(silent ? 12500 : 2400, undefined, { signal: request.signal });
                    c.enqueue(new TextEncoder().encode(frame));
                  }
                  c.close();
                } catch {
                  c.error(Error());
                }
              },
            }),
            { headers: reply.headers },
          );
        },
        "challenge",
      );
    let trial = open();
    t.after(async () => {
      await trial.close();
      store.close();
      db.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const check = () => trial.change({ action: "check", revision: trial.view().revision });
    for (const sql of [
      "UPDATE billing_gateway_prompts SET disputed=1 WHERE task='analysis'",
      "UPDATE billing_policy SET settings=json_set(settings,'$.mode','subscription') WHERE provider='claude-agent'",
      "UPDATE billing_request_holds SET fingerprint='other' WHERE task='analysis'",
      "UPDATE billing_gateway_usage SET output=1",
    ]) {
      db.exec("SAVEPOINT changed;" + sql);
      try {
        await assert.rejects(check());
      } finally {
        db.exec("ROLLBACK TO changed; RELEASE changed");
      }
    }
    const state = await check();
    assert.equal(state.trial?.challenge, true);
    assert.equal(state.blocked, false);
    const send = { action: "send", sample: "analysis", revision: state.revision } as const;
    for (const change of ["output=1", "micros=8888", "output=511,micros=8061"]) {
      db.exec("SAVEPOINT changed; UPDATE billing_gateway_usage SET " + change + " WHERE task='analysis'");
      try {
        await assert.rejects(trial.change({ ...send, question }));
        assert.equal(billing.view(routes).providers[0].override?.monthlyCents, 10);
      } finally {
        db.exec("ROLLBACK TO changed; RELEASE changed");
      }
    }
    await assert.rejects(trial.change(send));
    for (const invalid of [samples.hello, samples.analysis, " ", "x".repeat(801), "sk-ant-example", "a\u202Eb", "a\0b"]) {
      await assert.rejects(trial.change({ ...send, question: invalid }));
    }
    assert.equal(posts, 0);
    await trial.change({ ...send, question });
    await assert.rejects(trial.change({ ...send, question }));
    for (let i = 0; i < 600 && trial.view().status === "running"; i++) await wait(50);
    const done = trial.view();
    if (changed) {
      assert.equal(posts, 0);
      assert.equal(done.status, "failed");
      assert.deepEqual(previous(), before);
      return;
    }
    if (boundary) assert.ok(arrivals >= 3);
    assert.equal(posts, 1);
    assert.equal(done.status, silent ? "failed" : "completed", done.notice);
    assert.equal(done.requests, 3);
    assert.equal(done.stopCents, 99);
    assert.equal(done.reservedCents, silent ? 14 : 8);
    assert.equal(done.estimatedMicros, silent ? 8076 : 28071);
    assert.deepEqual(previous(), before);
    await trial.close();
    trial = open();
    await assert.rejects(check());
    assert.ok(trial.view().blocked);
    assert.equal(trial.view().reservedCents, done.reservedCents);
  });

const analysisCases = [
  { client: "success", limited: false, text: "Complete text", status: "completed" },
  { client: "success", limited: false, text: "", status: "partial" },
  { client: "success", limited: true, text: "Partial text", status: "partial" },
  { client: "success", limited: true, text: "", status: "partial" },
  { client: "success", limited: true, text: "  ", status: "partial" },
  { client: "error", limited: true, text: "Partial text", status: "partial" },
  { client: "error", limited: true, text: "", status: "partial" },
  { client: "error", limited: false, text: "", status: "failed" },
  { client: "cancel", limited: false, text: "Complete text", status: "cancelled" },
] as const;
for (const scenario of analysisCases)
  test(
    `measured analysis preserves the greeting hold · ${scenario.client} · ${scenario.limited ? "max_tokens" : "end_turn"} · ${scenario.text.length} characters`,
    { skip: process.platform !== "win32" },
    (t) => analysisAfterFailure(t, scenario),
  );

async function analysisAfterFailure(t: TestContext, { client, limited, text, status }: (typeof analysisCases)[number]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-trial-http-")));
  const db = openDb(join(root, "test.sqlite"));
  const store = windowsAccounts(root);
  let attempts = 0;
  const trial = claudeTrial(
    db,
    store,
    {
      identity: "synthetic",
      current: () => true,
      run: async (input) => {
        input.onInit?.();
        await post(input.url, input.key);
        throw Error("private-client-error");
      },
    },
    async (request) => {
      if (request.method === "GET") return Response.json({ type: "model", id: model });
      attempts++;
      return Response.json({ error: { message: "private-response-body" } }, { status: 403, headers: { "request-id": "private-header" } });
    },
  );
  t.after(async () => {
    await trial.close();
    store.close();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const key = "sk-ant-synthetic-" + randomUUID();
  const saved = await trial.change({ action: "save", key, revision: trial.view().revision });
  await trial.change({ action: "send", sample: "hello", revision: saved.revision });
  for (let n = 0; n < 300 && trial.view().status === "running"; n++) await wait(40);
  const v = trial.view();
  assert.equal(attempts, 1);
  assert.equal(v.status, "failed");
  assert.match(v.notice ?? "", /response · HTTP 403/);
  assert.equal(v.reservedCents, 4);
  assert.equal(v.blocked, true);
  const entries = db.prepare("SELECT outcome,reason FROM audit_log WHERE action='claude-trial'").all();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, "Last step · response · HTTP 403.");
  assert.doesNotMatch(JSON.stringify({ v, entries }), /private-|sk-ant-/);
  await assert.rejects(trial.change({ action: "send", sample: "hello", revision: v.revision }));
  await trial.close();
  const provider = providerFixture();
  const setup = (analysis: boolean) =>
    claudeTrial(
      db,
      store,
      {
        identity: "synthetic",
        current: () => true,
        run: async (input) => {
          assert.equal(input.prompt, samples.analysis);
          input.onInit?.();
          assert.equal(await post(input.url, input.key), 200);
          if (limited && client === "error") {
            // The SDK may ask to continue after max_tokens. No second
            // request may reach the provider or spoil the first receipt.
            assert.equal(await post(input.url, input.key), 400);
          }
          if (text) input.onText(text);
          if (client === "error") throw Error("private-client-error");
          return { sessionId: "analysis" };
        },
      },
      async (request) => {
        if (request.method === "GET") return Response.json({ type: "model", id: model });
        attempts++;
        assert.equal(request.headers.get("x-api-key"), key);
        assert.deepEqual(await request.json(), {
          model,
          messages: [{ role: "user", content: samples.analysis }],
          max_tokens: 512,
          stream: true,
          service_tier: "standard_only",
        });
        const row = new Billing(db).view([{ id: "claude-agent" }]).providers[0];
        assert.ok(row.blocked);
        assert.equal(row.reserved, 8);
        assert.equal(row.pending, 2);
        const response = await provider.stream(
          new Request(request.url, {
            method: "POST",
            redirect: "error",
            headers: { "x-api-key": provider.inference },
            body: JSON.stringify({ messages: [], service_tier: "standard_only", max_tokens: 128 }),
          }),
          "hello",
          0,
        );
        if (!limited) return response;
        const frames = (await response.text())
          .replace('"end_turn"', '"max_tokens"')
          .replace('"output_tokens":33', '"output_tokens":512')
          .replace('"input_tokens":6500', '"input_tokens":132');
        return new Response(frames, { headers: response.headers });
      },
      analysis,
    );
  const ordinary = setup(false);
  await assert.rejects(ordinary.change({ action: "check", revision: ordinary.view().revision }));
  await ordinary.close();
  const next = setup(true);
  const check = () => next.change({ action: "check", revision: next.view().revision });
  const savedHold = db.prepare("SELECT * FROM billing_request_holds WHERE state='unresolved'").get();
  for (const sql of [
    "UPDATE billing_request_holds SET fingerprint='other'",
    "UPDATE billing_gateway_prompts SET scope='other'",
    "UPDATE billing_gateway_prompts SET disputed=1",
    "UPDATE billing_policy SET settings=json_set(settings,'$.mode','subscription') WHERE provider='claude-agent'",
    "UPDATE billing_policy SET settings=json_set(settings,'$.monthlyCents',4) WHERE provider='claude-agent'",
    "UPDATE billing_tasks SET month='2000-01'",
  ]) {
    db.exec("SAVEPOINT mutation;" + sql);
    try {
      assert.equal(next.view().trial?.analysis, undefined);
      await assert.rejects(check());
    } finally {
      db.exec("ROLLBACK TO mutation; RELEASE mutation");
    }
  }
  const offered = await check();
  assert.equal(offered.trial?.analysis, samples.analysis);
  assert.equal(offered.blocked, false);
  assert.equal(offered.stopCents, 4);
  const send = { action: "send", sample: "analysis", revision: offered.revision } as const;
  await assert.rejects(next.change({ ...send, sample: "hello" }));
  db.exec("SAVEPOINT pause;UPDATE billing_policy SET revision=revision+1");
  try {
    await assert.rejects(next.change(send));
  } finally {
    db.exec("ROLLBACK TO pause;RELEASE pause");
  }
  assert.equal(attempts, 1);
  if (client === "cancel") {
    const complete = BillingRequests.prototype.complete;
    t.mock.method(
      BillingRequests.prototype,
      "complete",
      async function (this: BillingRequests, id: string, n: number) {
        const receipt = await complete.call(this, id, n);
        await next.change({ action: "cancel", revision: next.view().revision });
        return receipt;
      },
      { times: 1 },
    );
  }
  await next.change(send);
  await assert.rejects(next.change(send));
  for (let n = 0; n < 300 && next.view().status === "running"; n++) await wait(40);
  const final = next.view();
  assert.equal(attempts, 2);
  assert.equal(final.status, status, final.notice);
  assert.equal(final.resumable, false);
  assert.doesNotMatch(JSON.stringify(final), /private-client-error/);
  if (limited) {
    assert.match(final.notice ?? "", /output limit/);
    assert.deepEqual(final.lastMeasurement, { model, input: 132, output: 512, micros: 8076, provisional: true });
  }
  assert.equal(final.turns[0].text, text);
  if (status === "partial") assert.match(final.notice ?? "", text.trim() ? /reply may be incomplete/ : /No reply text was received/);
  if (status !== "completed") assert.match(final.notice ?? "", /Usage was measured/);
  assert.equal(final.lastMeasurement?.provisional, true);
  assert.equal(final.estimatedMicros, limited ? 8076 : 19995);
  assert.equal(final.budgetCents, limited ? 1 : 3);
  assert.equal(final.reservedCents, 4);
  assert.equal(final.stopCents, 8);
  assert.equal(final.requests, 2);
  assert.ok(final.blocked);
  assert.deepEqual(db.prepare("SELECT * FROM billing_request_holds WHERE state='unresolved'").get(), savedHold);
  await assert.rejects(next.change({ ...send, revision: final.revision }));
  await next.close();
  const reopened = setup(true);
  assert.ok(reopened.view().trial?.used);
  assert.deepEqual(reopened.view().lastMeasurement, final.lastMeasurement);
  assert.equal(reopened.view().estimatedMicros, final.estimatedMicros);
  if (limited && client === "success" && !text) {
    // Simulate the previous client exiting after metering but before
    // provisional completion. The measured cost remains visible without
    // consuming it twice or releasing either hold.
    db.exec("SAVEPOINT pending_measurement; UPDATE billing_gateway_prompts SET completed=NULL,micros=NULL WHERE completed IS NOT NULL");
    try {
      const pending = reopened.view();
      assert.equal(pending.estimatedMicros, 8076);
      assert.equal(pending.lastMeasurement?.provisional, false);
      assert.equal(pending.budgetCents, 0);
      assert.equal(pending.reservedCents, 8);
      assert.ok(pending.blocked);
      db.exec("UPDATE billing_tasks SET month='2000-01'");
      assert.equal(reopened.view().estimatedMicros, 0);
      assert.equal(reopened.view().reservedCents, 8);
    } finally {
      db.exec("ROLLBACK TO pending_measurement; RELEASE pending_measurement");
    }
  }
  assert.equal(reopened.view().reservedCents, 4);
  await assert.rejects(reopened.change({ action: "check", revision: reopened.view().revision }));
  await reopened.close();
}

for (const [name, mutate] of Object.entries({
  diagnostics: (s: string) => s.replace('"diagnostics":null', '"diagnostics":{"usage":{}}'),
  container: (s: string) => s.replace('"stop_sequence":null,"container":null', '"stop_sequence":null,"container":{"id":"unexpected"}'),
  citations: (s: string) => s.replace('"citations":null', '"citations":[{"text":"unpriced"}]'),
  truncated: (s: string) => s.split("event: message_stop")[0],
  missing: (s: string) => s.replace('"output_tokens":33', '"output_tokens":null'),
  cache: (s: string) => s.replace('"cache_read_input_tokens":0', '"cache_read_input_tokens":9'),
  model: (s: string) => s.replace(model, "unpriced"),
  error: (s: string) => s.replace("message_stop", "error"),
  stopUsage: (s: string) => s.replace('"type":"message_stop"', '"type":"message_stop","usage":{"cache_read_input_tokens":200}'),
  extraUsage: (s: string) => s.replace('"type":"message_start"', '"type":"message_start","usage":{"input_tokens":20000}'),
  nestedUsage: (s: string) => s.replace('"type":"content_block_start"', '"type":"content_block_start","metadata":{"usage":{"output_tokens":9}}'),
  missingBlockEnd: (s: string) => s.replace(/event: content_block_stop\ndata: .*?\n\n/, ""),
})) {
  test("unreliable Claude stream retains reservation for " + name, async (t) => {
    const f = fixture(t, run, mutate);
    f.change("send", { sample: name === "citations" ? "hello" : "tool" });
    const v = await f.finish();
    assert.equal(f.served(), 1);
    assert.equal(v.reservedCents, 10);
    assert.equal(v.estimatedMicros, 0);
    assert.equal(v.reportedCents, null);
    assert.equal(v.blocked, true);
    assert.throws(() => f.change("send", { sample: "hello" }));
  });
}

test("registry withdrawal, unknown prices and unrecognized endpoints prevent transport", async (t) => {
  for (const variant of ["withdraw", "model", "endpoint"]) {
    const f = fixture(t, async ({ url, key }) => {
      if (variant === "withdraw") f.grant(false);
      await post(url, key, variant === "model" ? "unpriced" : model, variant === "endpoint" ? "/other" : "/v1/messages");
      return { sessionId: "test" };
    });
    f.change("send", { sample: "hello" });
    await f.finish();
    assert.equal(f.served(), 0);
  }
});

test("an automatic correction and controller recreation respect the owner's pause", async (t) => {
  const f = fixture(t, run);
  f.change("send", { sample: "hello" });
  assert.equal((await f.finish()).estimatedMicros, 19995);
  const billing = new Billing(f.db);
  const through = Date.now();
  const s = {
    provider: "claude-agent",
    account: f.account.id,
    month: new Date(through).toISOString().slice(0, 7),
    through,
    currency: "USD" as const,
    cents: 99,
  };
  await wait(10);
  assert.equal(billing.statements.record(s), "paused");
  f.change("pause");
  assert.equal(billing.statements.record({ ...s, revision: 1, cents: 2 }), "matched");
  assert.ok(f.runtime.view().ownerPaused);
  assert.throws(() => f.change("send", { sample: "hello" }));
  await f.runtime.close();
  const reopened = claudeRuntime(f.options);
  try {
    assert.ok(reopened.view().ownerPaused);
    assert.throws(() => reopened.change({ action: "send", sample: "hello", revision: reopened.view().revision }));
  } finally {
    await reopened.close();
  }
});

for (const action of ["disable", "cancel", "withdraw"])
  test(action + " during settlement cannot restore a session", async (t) => {
    const resumed: (string | undefined)[] = [];
    const f = fixture(t, async (input) => {
      resumed.push(input.resume);
      return run(input);
    });
    const complete = BillingRequests.prototype.complete;
    t.mock.method(
      BillingRequests.prototype,
      "complete",
      function (this: BillingRequests, id: string, n: number) {
        const job = complete.call(this, id, n);
        queueMicrotask(() => (action === "withdraw" ? f.grant(false) : f.change(action)));
        return job;
      },
      { times: 1 },
    );
    f.change("send", { sample: "hello" });
    const state = await f.finish();
    assert.notEqual(state.status, "completed");
    assert.equal(state.resumable, false);
    assert.equal(state.reservedCents, 0);
    assert.equal(state.estimatedMicros, 19995);
    if (action === "withdraw") {
      assert.ok(state.blocked);
      return;
    }
    if (action === "disable") f.change("enable");
    assert.throws(() => f.change("send", { sample: "followup" }));
    f.change("send", { sample: "hello" });
    assert.equal((await f.finish()).status, "completed");
    assert.deepEqual(resumed, [undefined, undefined]);
  });
