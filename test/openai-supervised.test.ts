import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { supervisedChat, previewChat } from "../src/api-routes/provider-chat.ts";
import { simulation } from "../src/api-routes/provider-simulation.ts";
import { openAISession, type GPTSession } from "../src/api-routes/openai-session.ts";
import { providerSetup, type Account } from "../src/api-routes/accounts.ts";
import { textModels } from "../src/api-routes/provider-models.ts";
import { gptStream, openAICosts, openAITransport } from "../src/api-routes/openai-transport.ts";
import { providerStatement } from "../src/api-routes/provider-costs.ts";
import { fixtureRequest } from "../experiments/api-route-offline/openai-fixture.mjs";
import { gptCommand } from "../app/openai-approval.mjs";
import { applyRecovery, previewRecovery } from "../operators/gpt-recovery.ts";

const provider = "openai-api";
const limits = { monthlyCents: 100, taskCents: 25, stopPercent: 99 };
const key = "synthetic-inference";
const project = "proj_example";
const admin = "sk-admin-synthetic-test";
function temp(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-gpt-")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}
function fixture(t: TestContext, reply: (req: Request) => Promise<Response> = fixtureRequest, reporting = false, budget = limits, legacy = false) {
  t.after(() => chat.close());
  const file = join(temp(t), "gpt.sqlite");
  // Inspect bodies on snapshots, but observe cancellation on the actual
  // transport requests. Node can collect a clone's forwarding listener.
  const transport: Request[] = [];
  const requests: Request[] = [];
  let enabled = true,
    revision = randomUUID();
  function open(scope: string | null = project, reports = reporting) {
    const db = openDb(file);
    const account: Account = { id: scope ?? "default-account", provider, label: "test", enabled: false, revision, reporting: reports };
    const session: GPTSession = {
      limits: budget,
      project: scope ?? undefined,
      rehearsal: !legacy,
      account,
      store: {
        current: (a) => a === account && enabled,
        withKey(a, purpose, send) {
          assert.equal(a, account);
          assert.ok(enabled);
          return send(purpose === "inference" ? key : admin);
        },
        close() {},
      },
    };
    const chat = supervisedChat(db, session, (req) => {
      transport.push(req);
      requests.push(req.clone());
      return reply(req);
    });
    return {
      ...chat,
      db,
      async close() {
        await chat.close();
        db.close();
      },
    };
  }
  let chat = open(legacy ? null : project);
  return {
    get chat() {
      return chat;
    },
    requests,
    transport,
    revoke() {
      enabled = false;
    },
    async reopen(rotate = false, scope: string | null = project, reports = reporting, afterClose?: () => void) {
      await chat.close();
      afterClose?.();
      if (rotate) {
        revision = randomUUID();
        enabled = true;
      }
      chat = open(scope, reports);
      return chat;
    },
  };
}
type Chat = ReturnType<typeof fixture>["chat"];
const prompt = (chat: Chat) => ({ action: "prompt" as const, revision: chat.view().revision, text: "Hello GPT" });
async function send(chat: Chat) {
  const q = chat.prepare(prompt(chat));
  chat.confirm(q.nonce);
  assert.throws(() => chat.confirm(q.nonce));
  await chat.idle();
}
// The controller can stall before headers, between SSE events or before EOF.
// It deliberately ignores the request signal to test local cancellation.
async function controlledGPT(t: TestContext, noHeaders = false) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 9, 18, 15) });
  const posted = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let frames!: string[];
  const f = fixture(t, async (req) => {
    if (req.method === "GET") return fixtureRequest(req);
    if (noHeaders) {
      posted.resolve();
      return new Promise<Response>(() => {});
    }
    const response = await fixtureRequest(req);
    frames = (await response.text())
      .split("\n\n")
      .filter(Boolean)
      .map((s) => s + "\n\n");
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          stream = c;
          posted.resolve();
        },
      }),
      { headers: response.headers },
    );
  });
  const c = f.chat;
  c.confirm(c.prepare(prompt(c)).nonce);
  await posted.promise;
  await setImmediate();
  globalThis.gc?.();
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  async function write(part: string) {
    stream.enqueue(Buffer.from(part));
    await setImmediate();
  }
  async function held(rotate = false) {
    assert.equal(c.view().running, false);
    await c.idle();
    assert.ok(f.transport[1].signal.aborted);
    const reopened = await f.reopen(rotate);
    assert.equal(reopened.view().reservedCents, 25);
    assert.equal(reopened.view().estimatedMicros, 0);
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM billing_gateway_usage").get()?.n, 0);
    assert.ok(reopened.view().blocked);
    assert.throws(() => reopened.prepare(prompt(reopened)));
    assert.equal(f.requests.length, 2);
    return reopened.view();
  }
  return { f, c, tick, stream, frames, write, held };
}
test("GPT quiet periods do not refresh financial observations or stop a bounded request", async (t) => {
  const { c, tick, frames, write, stream, f } = await controlledGPT(t);
  const observation = () => c.db.prepare("SELECT observed,estimate,stopping FROM billing_tasks").get();
  const before = observation();
  await tick(15000);
  await write(frames.slice(0, 4).join(""));
  await tick(29999);
  await write(frames[4]);
  await tick(12600);
  assert.deepEqual(observation(), before);
  assert.equal(c.view().reservedCents, 25);
  assert.equal(c.view().estimatedMicros, 0);
  assert.equal(c.view().turns[0].text, "Offline GPT first turn.");
  assert.throws(() => c.prepare(prompt(c)));
  await write(frames.slice(5).join(""));
  stream.close();
  await c.idle();
  await tick(120000);
  assert.equal(c.view().status, "completed");
  assert.equal(c.view().reservedCents, 0);
  assert.equal(c.view().estimatedMicros, 102);
  assert.equal(f.requests.length, 2);
  assert.equal(f.transport[1].signal.aborted, false, String(f.transport[1].signal.reason));
});
for (const stall of ["headers", "keepalive", "EOF"]) {
  test("GPT inactivity at " + stall + " retains the original hold through restart", async (t) => {
    const { tick, frames, write, held, c } = await controlledGPT(t, stall === "headers");
    if (stall !== "headers") await write(frames.slice(0, stall === "EOF" ? frames.length : 5).join(""));
    await tick(29999);
    if (stall === "keepalive")
      await write(": keep-alive\n\n" + frames[4].replace("Offline GPT first turn.", "").replace('"sequence_number":4', '"sequence_number":5'));
    assert.ok(c.view().running);
    await tick(1);
    const v = await held();
    assert.match(v.notice!, /inactive for 30 seconds/);
    if (stall !== "headers") assert.match(v.notice!, /stream read · HTTP 200/);
  });
}
test("GPT cannot accept a late delta before delayed timeout callbacks run", async (t) => {
  const { frames, write, held } = await controlledGPT(t);
  await write(frames.slice(0, 4).join(""));
  t.mock.timers.setTime(Date.now() + 30000);
  await write(frames[4]);
  const v = await held();
  assert.match(v.notice!, /inactive for 30 seconds/);
  assert.equal(v.turns[0].text, "");
});
test("GPT progress cannot extend the overall deadline", async (t) => {
  const { c, tick, frames, write, held } = await controlledGPT(t);
  await write(frames.slice(0, 4).join(""));
  for (let i = 4; i < 8; i++) {
    await tick(25000);
    await write(frames[4].replace('"sequence_number":4', '"sequence_number":' + i));
  }
  await tick(14999);
  assert.ok(c.view().running);
  await tick(1);
  assert.match((await held()).notice!, /115-second time limit/);
});
for (const stop of ["pause", "cancel", "revoke", "monthly limit"] as const) {
  test("GPT still enforces " + stop + " during a quiet stream", async (t) => {
    const { c, tick, frames, write, held, f } = await controlledGPT(t);
    await write(frames.slice(0, 5).join(""));
    await tick(15000);
    assert.ok(c.view().running);
    if (stop === "revoke") f.revoke();
    else if (stop === "monthly limit")
      c.db.exec(`INSERT INTO billing_tasks (id,provider,integration,source,month,mode,reserved,stop_at,opened,observed,charged)
      SELECT 'other',provider,integration,source,month,mode,99,99,opened,observed,99 FROM billing_tasks`);
    else c.change({ action: stop, revision: c.view().revision });
    await tick(1000);
    if (stop === "monthly limit") assert.ok(c.db.prepare("SELECT 1 FROM audit_log WHERE reason LIKE '%monthly threshold'").get());
    assert.doesNotMatch(c.view().notice!, /inactive|time limit/);
    const v = await held(stop === "revoke");
    assert.equal(v.ownerPaused, stop === "pause");
  });
}
for (const change of [
  "late timer",
  "revoked",
  "cancelled",
  "in time",
  "delay before commit",
  "delay after commit",
  "failed commit",
  "revoked at commit",
] as const) {
  test("GPT queued settlement with " + change + " checks authority and deadline at the writer", async (t) => {
    const { f, c, frames, tick, write, stream } = await controlledGPT(t);
    await tick(28000);
    await write(frames.slice(0, 4).join(""));
    for (const [index, text] of ["Offline ", "GPT ", "first turn."].entries()) {
      await tick(28000);
      await write(frames[4].replace("Offline GPT first turn.", text).replace('"sequence_number":4', '"sequence_number":' + (4 + index)));
    }
    await tick(2999);
    stream.enqueue(
      Buffer.from(
        frames
          .slice(5)
          .join("")
          .replace(/"sequence_number":(\d+)/g, (_, n) => '"sequence_number":' + (Number(n) + 2)),
      ),
    );
    stream.close();
    const counted = c.db.prepare("SELECT micros FROM billing_gateway_usage");
    for (let i = 0; i < 20 && !counted.get(); i++) await setImmediate();
    assert.equal(counted.get()?.micros, 102);
    assert.equal(c.db.prepare("SELECT completed FROM billing_gateway_prompts").get()?.completed, null);
    if (change === "late timer") t.mock.timers.setTime(Date.now() + 2);
    if (change === "revoked") f.revoke();
    if (change === "cancelled") c.change({ action: "cancel", revision: c.view().revision });
    // Cross the deadline on either side of the synchronous COMMIT, after
    // the writer has accepted the receipt but before the caller resumes.
    const exec = c.db.exec.bind(c.db);
    let intercepted = false;
    if (change.endsWith("commit"))
      c.db.exec = (sql) => {
        if (sql !== "COMMIT" || intercepted) return exec(sql);
        intercepted = true;
        if (change === "failed commit") throw Error("Synthetic commit failure");
        if (change === "delay before commit") t.mock.timers.setTime(Date.now() + 2);
        exec(sql);
        if (change === "delay after commit") t.mock.timers.setTime(Date.now() + 2);
        if (change === "revoked at commit") f.revoke();
      };
    await c.idle();
    assert.equal(intercepted, change.endsWith("commit"));
    const ok = change === "in time" || change.startsWith("delay") || change === "revoked at commit";
    if (change === "late timer") assert.match(c.view().notice!, /115-second time limit/);
    if (change === "revoked at commit") assert.equal(c.view().status, "failed");
    const reopened = await f.reopen(change.startsWith("revoked"));
    assert.equal(reopened.db.prepare("SELECT micros FROM billing_gateway_usage").get()?.micros, 102);
    assert.equal(reopened.db.prepare("SELECT completed FROM billing_gateway_prompts").get()?.completed !== null, ok);
    assert.equal(reopened.view().reservedCents, ok ? 0 : 25);
    assert.equal(reopened.view().blocked, !ok);
    if (!ok) assert.throws(() => reopened.prepare(prompt(reopened)));
    else if (change !== "revoked at commit") {
      assert.equal(reopened.view().status, "completed");
      assert.equal(reopened.view().turns[0].text, "Offline GPT first turn.");
      assert.equal(reopened.prepare(prompt(reopened)).history, 1);
      reopened.dismiss();
    }
    assert.equal(f.requests.length, 2);
  });
}
async function interruptedLegacy(t: TestContext) {
  const f = fixture(
    t,
    async (req) => {
      const r = await fixtureRequest(req);
      if (req.method === "GET") return r;
      return new Response((await r.text()).split("event: response.completed")[0], { headers: r.headers });
    },
    false,
    limits,
    true,
  );
  await send(f.chat);
  const db = f.chat.db;
  assert.match(f.chat.view().notice!, /missing completion/);
  assert.equal(f.chat.view().reservedCents, 25);
  db.prepare("UPDATE chat_turns SET notice=?").run("Turn failed. Usage uncertain. Budget remains on hold.");
  const reading = { month: new Date().toISOString().slice(0, 7), requests: 1, tokens: 2900, displayedCents: 1 };
  const review = previewRecovery(db, reading);
  assert.equal(review.upperMicros, 13050);
  assert.equal(review.budgetCents, 2);
  assert.doesNotMatch(JSON.stringify(review), /Hello GPT|Offline GPT/);
  return { f, db, reading, binding: review.binding };
}
test("dashboard recovery is atomic, replay-proof and never creates a token split", async (t) => {
  const { f, db, reading, binding } = await interruptedLegacy(t);
  db.exec("CREATE TEMP TRIGGER no_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.throws(() => applyRecovery(db, reading, binding));
  assert.equal(previewRecovery(db, reading).binding, binding);
  db.exec("DROP TRIGGER no_audit");
  f.chat.change({ action: "pause", revision: f.chat.view().revision });
  applyRecovery(db, reading, binding);
  assert.throws(() => applyRecovery(db, reading, binding));
  assert.equal(db.prepare("select count(*) n from billing_gateway_usage").get()?.n, 0);
  assert.equal(db.prepare("select count(*) n from audit_log where action='gpt-dashboard-recovery'").get()?.n, 1);
  const c = await f.reopen(false, null);
  assert.throws(() => applyRecovery(c.db, reading, binding));
  const v = c.view();
  assert.equal(v.estimatedMicros, 13050);
  assert.equal(v.reservedCents, 0);
  assert.equal(v.budgetCents, 2);
  assert.equal(v.reportedCents, null);
  assert.ok(v.blocked && v.ownerPaused);
  assert.equal(v.turns[0].measurement, undefined);
  assert.equal(v.turns[0].text, "Offline GPT first turn.");
  assert.match(v.notice!, /split unknown/);
  assert.equal(v.canContinue, false);
  assert.throws(() => c.prepare(prompt(c)));
  c.change({ action: "resume", revision: v.revision });
  assert.equal(c.prepare(prompt(c)).history, 0);
  c.dismiss();
  assert.equal(f.requests.length, 2);
  await send(c);
  assert.equal(f.requests.length, 4);
  assert.equal((await f.requests[3].json()).input.length, 1);
});
test("dashboard recovery rejects changed evidence, scope, overlapping usage and additional reservations", async (t) => {
  const { db, reading, binding } = await interruptedLegacy(t);
  for (const delta of [
    { requests: 2 },
    { month: "2000-01" },
    { tokens: 1 },
    { tokens: 2901 },
    { displayedCents: 0 },
    { tokens: 1e6 },
    { displayedCents: 10 },
  ]) {
    assert.throws(() => applyRecovery(db, { ...reading, ...delta }, binding));
  }
  assert.throws(() => applyRecovery(db, reading, "stale"));
  db.exec("PRAGMA synchronous=OFF");
  assert.throws(() => applyRecovery(db, reading, binding));
  db.exec("PRAGMA synchronous=FULL");
  for (const sql of [
    "UPDATE chat_turns SET text=replace(text,'first','other')",
    "UPDATE gpt_profile SET rehearsal=1",
    "UPDATE billing_gateway_prompts SET disputed=1",
    "UPDATE billing_gateway_prompts SET scope='different'",
    "UPDATE billing_tasks SET reserved=24",
    "UPDATE billing_request_holds SET attempt='different'",
    "INSERT INTO billing_request_holds(task,attempt,fingerprint,ceiling,opened,state) SELECT task,'second',fingerprint,ceiling,opened,state FROM billing_request_holds",
    "INSERT INTO billing_gateway_usage SELECT task,attempt,1,1,1 FROM billing_request_holds",
  ]) {
    const copy = join(temp(t), "test.sqlite");
    db.prepare("VACUUM INTO ?").run(copy);
    const changed = openDb(copy);
    try {
      assert.equal(previewRecovery(changed, reading).binding, binding);
      changed.exec(sql);
      assert.throws(() => applyRecovery(changed, reading, binding));
    } finally {
      changed.close();
    }
  }
  assert.equal(previewRecovery(db, reading).binding, binding);
});
test("GPT refuses direct, declined, expired-by-change and reused sends before model lookup", async (t) => {
  const f = fixture(t);
  const c = f.chat;
  const cmd = prompt(c);
  assert.throws(() => c.change(cmd));
  const first = c.prepare(cmd);
  c.dismiss();
  assert.throws(() => c.confirm(first.nonce));
  const next = c.prepare(cmd);
  c.change({ action: "new", revision: c.view().revision, model: textModels[1].id });
  assert.throws(() => c.confirm(next.nonce));
  assert.throws(() => c.prepare(cmd));
  const third = c.prepare(prompt(c));
  f.revoke();
  assert.throws(() => c.confirm(third.nonce));
  assert.equal(f.requests.length, 0);
  assert.equal(c.view().reservedCents, 0);
  assert.equal(c.view().turns.length, 0);
});
test("native dialog defaults to Cancel, verifies focus and never passes a renderer operation", async () => {
  for (const mode of ["decline", "focus", "approve"]) {
    let focused = true;
    const ops: string[] = [];
    const call = async (msg: { op: string; nonce?: string }) => {
      ops.push(msg.op);
      if (msg.op === "prepare")
        return { approval: { nonce: "private", model: textModels[0].id, prompt: "Hello", max: 10, history: 0, reservedCents: 25, stopCents: 99, ceiling: 5 } };
      if (msg.op === "confirm") assert.equal(msg.nonce, "private");
      return { view: { provider } };
    };
    const result = await gptCommand(
      { action: "prompt", op: "confirm", nonce: "fake" },
      call,
      (options: { cancelId: number; defaultId: number; detail: string }) => {
        assert.equal(options.defaultId, 0);
        assert.equal(options.cancelId, 0);
        assert.match(options.detail, /Hello/);
        if (mode === "focus") focused = false;
        return { response: mode === "decline" ? 0 : 1 };
      },
      () => focused,
    );
    assert.deepEqual(ops, ["prepare", mode === "approve" ? "confirm" : "dismiss"]);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});
test("both model snapshots use a scoped preflight, one paid POST and durable measured history", async (t) => {
  const f = fixture(t);
  const c = f.chat;
  assert.throws(() => previewChat(c.db, provider, limits, simulation(c.db, provider)));
  for (const m of textModels.filter((m) => m.provider === provider)) {
    if (m.id !== c.view().model) c.change({ action: "new", revision: c.view().revision, model: m.id });
    const start = f.requests.length;
    const q = c.prepare(prompt(c));
    assert.equal(q.model, m.id);
    assert.equal(q.history, 0);
    assert.equal(q.reservedCents, 25);
    assert.ok(q.ceiling <= 24);
    assert.equal(f.requests.length, start);
    c.confirm(q.nonce);
    await c.idle();
    assert.equal(c.view().status, "completed", c.view().notice);
    assert.equal(c.view().reservedCents, 0);
    assert.equal(c.view().turns[0].measurement!.micros, m === textModels[0] ? 102 : 28);
    await send(c);
    assert.equal(f.requests.length, start + 4);
    const [check, post, , followup] = f.requests.slice(start);
    assert.equal(check.url, "https://api.openai.com/v1/models/" + m.id);
    assert.equal(post.url, "https://api.openai.com/v1/responses");
    assert.equal(post.headers.get("OpenAI-Project"), project);
    assert.equal(post.headers.get("Authorization"), "Bearer " + key);
    const body = await post.json();
    assert.equal(body.max_output_tokens, q.max);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.tools, undefined);
    assert.equal((await followup.json()).input.length, 3);
    assert.doesNotMatch(JSON.stringify(c.view()), /synthetic-inference|sk-admin/);
  }
  const restarted = await f.reopen();
  assert.equal(restarted.view().turns.length, 2);
  const rotated = await f.reopen(true);
  assert.equal(rotated.view().turns.length, 0);
  assert.ok(rotated.view().estimatedMicros > 0);
  assert.equal(f.requests.length, 8);
});
test("failed model check releases no charge and no prompt is transmitted", async (t) => {
  const f = fixture(t, async () => Response.json({ error: "private detail" }, { status: 403 }));
  await send(f.chat);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, "GET");
  assert.equal(f.chat.view().reservedCents, 0);
  assert.equal(f.chat.view().blocked, false);
  assert.doesNotMatch(JSON.stringify(f.chat.view()), /private detail/);
  assert.match(f.chat.view().notice!, /model access · HTTP 403/);
});
test("owner pause during model lookup prevents the POST and survives a new process", async (t) => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(t, async (req) => {
    await gate.promise;
    return fixtureRequest(req);
  });
  const c = f.chat;
  c.confirm(c.prepare(prompt(c)).nonce);
  assert.equal(f.requests.length, 1);
  c.change({ action: "pause", revision: c.view().revision });
  gate.resolve();
  await c.idle();
  assert.equal(f.requests.length, 1);
  const next = await f.reopen();
  assert.equal(next.view().reservedCents, 0);
  assert.equal(next.view().ownerPaused, true);
  assert.throws(() => next.prepare(prompt(next)));
});
test("a revoked session cannot forward the question after a successful preflight", async (t) => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(t, async (req) => {
    await gate.promise;
    return fixtureRequest(req);
  });
  const c = f.chat;
  c.confirm(c.prepare(prompt(c)).nonce);
  f.revoke();
  gate.resolve();
  await c.idle();
  assert.equal(f.requests.length, 1);
  assert.equal(c.view().reservedCents, 0);
  assert.equal(c.view().blocked, true);
});
test("missing terminal response retains the reservation across restart", async (t) => {
  const f = fixture(t, async (req) => {
    const r = await fixtureRequest(req);
    if (req.method === "GET") return r;
    const body = (await r.text()).split("event: response.completed")[0];
    return new Response(body, { headers: r.headers });
  });
  await send(f.chat);
  assert.equal(f.chat.view().status, "failed");
  const c = await f.reopen();
  assert.equal(c.view().reservedCents, 25);
  assert.throws(() => c.prepare(prompt(c)));
  assert.equal(f.requests.length, 2);
});
for (const [name, frame, field, bad] of [
  ["text", "output_text.done", '"text":"Offline GPT first turn."', '"text":"different"'],
  ["part", "content_part.done", '"text":"Offline GPT first turn."', '"text":"different"'],
  ["item", "output_item.done", '"text":"Offline GPT first turn."', '"text":"different"'],
  ["incomplete details", "completed", '"status":"completed"', '"status":"completed","incomplete_details":{"reason":"max_output_tokens"}'],
  ["item status", "completed", '"role":"assistant","status":"completed"', '"role":"assistant","status":"incomplete"'],
  ["item ID", "output_text.delta", '"item_id":"msg_', '"item_id":"different_'],
]) {
  test("contradictory GPT " + name + " retains the hold and prevents replay after restart", async (t) => {
    let changed = false;
    const f = fixture(t, async (req) => {
      const r = await fixtureRequest(req);
      if (req.method === "GET") return r;
      const body = (await r.text())
        .split("\n\n")
        .map((line) => {
          if (!line.startsWith("event: response." + frame + "\n")) return line;
          const result = line.replace(field, bad);
          changed = result !== line;
          return result;
        })
        .join("\n\n");
      return new Response(body, { headers: r.headers });
    });
    await send(f.chat);
    assert.ok(changed);
    assert.equal(f.chat.view().status, "failed");
    const c = await f.reopen();
    assert.equal(c.view().estimatedMicros, 0);
    assert.equal(c.view().reservedCents, 25);
    assert.throws(() => c.prepare(prompt(c)));
    assert.equal(f.requests.length, 2);
  });
}
for (const [field, reason] of [
  ['"cache_write_tokens":1', "cache write usage"],
  ['"cache_write_tokens":null', "cache write usage"],
  ['"extra_private_field":"sensitive-test"', "token usage"],
])
  test("GPT rejects unsupported input detail " + field + " with a safe persistent diagnostic", async (t) => {
    const f = fixture(t, async (req) => {
      const r = await fixtureRequest(req);
      if (req.method === "GET") return r;
      return new Response((await r.text()).replace('"cache_write_tokens":0', field), { headers: r.headers });
    });
    await send(f.chat);
    const c = await f.reopen();
    assert.equal(c.view().reservedCents, 25);
    assert.equal(c.view().blocked, true);
    assert.ok(c.view().notice?.includes(reason + " · HTTP 200"), c.view().notice);
    assert.doesNotMatch(c.view().notice!, /private_field|sensitive-test|synthetic|Hello GPT/);
  });
test("GPT reports only the stage and status for a rejected POST", async (t) => {
  const f = fixture(t, async (req) => (req.method === "GET" ? fixtureRequest(req) : new Response("sensitive-test", { status: 429 })));
  await send(f.chat);
  assert.match(f.chat.view().notice!, /^GPT request failed \(headers · HTTP 429\)/);
  assert.doesNotMatch(f.chat.view().notice!, /sensitive-test/);
  assert.equal(f.chat.view().reservedCents, 25);
});
test("post-failure meter cleanup does not mask the GPT receipt failure", async (t) => {
  const f = fixture(t);
  f.chat.db.exec("CREATE TEMP TRIGGER reject_usage BEFORE INSERT ON billing_gateway_usage BEGIN SELECT RAISE(ABORT,'private detail'); END");
  await send(f.chat);
  const c = await f.reopen();
  assert.match(c.view().notice!, /^Reply received, verification failed \(receipt commit · HTTP 200\)/);
  assert.doesNotMatch(c.view().notice!, /private detail|monitor stopped/);
  assert.equal(c.view().reservedCents, 25);
});
for (const [label, oldValue, newValue, stage] of [
  ["early usage", '"object":"response"', '"object":"response","usage":{"input_tokens_details":{"cache_write_tokens":1}}', "unexpected usage"],
  [
    "progress usage",
    '"type":"response.in_progress","response":{',
    '"type":"response.in_progress","response":{"usage":{"output_tokens":1},',
    "unexpected usage",
  ],
  ["top-level usage", '"type":"response.output_text.delta"', '"type":"response.output_text.delta","usage":{"input_tokens":1}', "unexpected usage"],
  ["repeated cache writes", '"cache_write_tokens":0', '"cache_write_tokens":1,"cache_write_tokens":0', "event JSON"],
  ["underflow cache writes", '"cache_write_tokens":0', '"cache_write_tokens":1e-999', "event JSON"],
  ["escaped repeated name", '"cache_write_tokens":0', '"cache_write_tokens":1,"cache_write_\\u0074okens":0', "event JSON"],
  ["nested repeated usage", '"usage":{"input_tokens":', '"usage":{},"usage":{"input_tokens":', "event JSON"],
])
  test("GPT refuses " + label + " before settlement and after restart", async (t) => {
    let changed = false;
    const f = fixture(t, async (req) => {
      const r = await fixtureRequest(req);
      if (req.method === "GET") return r;
      const data = await r.text();
      const modified = data.replace(oldValue, newValue);
      changed = modified !== data;
      return new Response(modified, { headers: r.headers });
    });
    await send(f.chat);
    assert.ok(changed);
    const c = await f.reopen();
    assert.equal(c.view().status, "failed");
    assert.ok(c.view().notice?.includes(stage), c.view().notice);
    assert.equal(c.view().reservedCents, 25);
    assert.equal(c.view().estimatedMicros, 0);
    assert.ok(c.view().blocked);
    assert.throws(() => c.prepare(prompt(c)));
    assert.equal(f.requests.length, 2);
  });
test("valid deltas are provisional until complete, consistent and fully drained", async () => {
  const model = textModels[0];
  const response = await fixtureRequest(
    new Request("https://api.openai.com/v1/responses", {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + key },
      body: JSON.stringify({ model: model.id, input: [{}], stream: true, store: false, max_output_tokens: 128 }),
    }),
  );
  const body = await response.text();
  const read = (text: string) => gptStream(model, new Response(text, { headers: response.headers }), 128, () => {});
  assert.equal((await read(body.replaceAll("\n", "\r\n"))).usage.tokens.output, 12);
  assert.ok(body.includes('"cache_write_tokens":0'));
  const quoted = '{"key":"value","key":"}","other":"\\""}';
  const allowed = body
    .replaceAll('"status":"in_progress"', '"status":"in_progress","usage":null')
    .replaceAll('"Offline GPT first turn."', JSON.stringify(quoted));
  assert.equal((await read(allowed)).text, quoted);
  assert.equal((await read(body.replace(',"cache_write_tokens":0', ""))).usage.tokens.output, 12);
  await assert.rejects(read(body.replace('"reasoning_tokens":0', '"reasoning_tokens":0,"cache_write_tokens":0')));
  const minimal =
    body
      .split("\n\n")
      .filter((line) => /^event: response\.(created|output_text\.delta|completed)\n/.test(line))
      .map((line, index) => line.replace(/"sequence_number":\d+/, '"sequence_number":' + index))
      .join("\n\n") + "\n\n";
  assert.equal((await read(minimal)).text, "Offline GPT first turn.");
  const partial = body
    .replaceAll("response.completed", "response.incomplete")
    .replaceAll('"status":"completed"', '"status":"incomplete"')
    .replace('"service_tier":', '"incomplete_details":{"reason":"max_output_tokens"},"service_tier":');
  assert.equal((await read(partial)).limited, true);
  assert.equal((await read(body.replace(/"sequence_number":(\d+)/g, (_, n) => '"sequence_number":' + (Number(n) + 1)))).usage.tokens.output, 12);
  for (const bad of [
    body + "data: {}\n\n",
    body.replace("first turn", "wrong turn"),
    body.replace("response.completed", "response.failed"),
    body.replace('"sequence_number":1', '"sequence_number":0'),
    body.replace('"total_tokens":76', '"total_tokens":101'),
    body.replace(model.id, "wrong-model"),
    body.replace('"reasoning_tokens":0', '"reasoning_tokens":12'),
  ]) {
    assert.notEqual(body, bad);
    await assert.rejects(read(bad));
  }
});
test("GPT uses the local estimate immediately and checks project costs every five hours while open", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 9, 18, 21) });
  const f = fixture(t, fixtureRequest, true, { monthlyCents: 1, taskCents: 1, stopPercent: 99 });
  await f.chat.poll();
  const reads = () => f.requests.filter((r) => r.url.includes("/organization/costs")).length;
  assert.equal(reads(), 2);
  await send(f.chat);
  assert.equal(f.chat.view().estimatedMicros, 102);
  assert.equal(f.chat.view().reportedCents, null);
  assert.equal(f.chat.view().reservedCents, 0);
  assert.equal(f.chat.view().budgetCents, 1);
  const period = 5 * 3600000;
  for (const expected of [4, 6]) {
    t.mock.timers.tick(period - 1);
    await setImmediate();
    assert.equal(reads(), expected - 2);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(reads(), expected);
    assert.equal(f.chat.view().reportedCents, 0);
    assert.ok(f.chat.view().blocked && f.chat.view().exhausted);
    assert.equal(f.chat.view().budgetCents, 1);
  }
  f.revoke();
  t.mock.timers.tick(period);
  await setImmediate();
  assert.equal(reads(), 6);
  assert.equal(f.requests.filter((r) => r.method === "POST").length, 1);
});

for (const missing of ["input_tokens", "output_tokens", "total_tokens", "details", "both", "contradiction"]) {
  test("GPT reconciles only unambiguous token counts · " + missing, async (t) => {
    const f = fixture(t, async (req) => {
      const response = await fixtureRequest(req);
      if (req.method === "GET") return response;
      const data = (await response.text()).replace(/data: (.+)/g, (s, body) => {
        if (!body.includes('"usage":{')) return s;
        const event = JSON.parse(body);
        const usage = event.response.usage;
        if (missing === "details") usage.input_tokens_details = usage.output_tokens_details = null;
        else if (missing === "both") {
          delete usage.input_tokens;
          delete usage.output_tokens;
        } else if (missing === "contradiction") {
          delete usage.input_tokens;
          usage.total_tokens = 10;
        } else delete usage[missing];
        return "data: " + JSON.stringify(event);
      });
      return new Response(data, { headers: response.headers });
    });
    await send(f.chat);
    const c = await f.reopen();
    const ok = missing !== "both" && missing !== "contradiction";
    assert.equal(c.view().reservedCents, ok ? 0 : 25);
    assert.equal(c.view().estimatedMicros, ok ? 102 : 0);
    if (ok) {
      const m = c.view().turns[0].measurement!;
      assert.ok(m.provisional && m.input === 64 && m.output === 12);
      if (missing === "details") assert.ok(m.cached === undefined && m.reasoning === undefined);
      assert.equal(c.prepare(prompt(c)).history, 1);
    } else assert.throws(() => c.prepare(prompt(c)));
  });
}

test("rounded project reports cannot reset gross spend when switching or omitting projects", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-18T15:00:00Z") });
  const f = fixture(t, fixtureRequest, true, { monthlyCents: 1, taskCents: 1, stopPercent: 99 });
  await f.chat.poll();
  await send(f.chat);
  t.mock.timers.tick(86400000);
  await f.chat.poll();
  assert.equal(f.chat.view().reportedCents, 0);
  assert.equal(f.chat.view().estimatedMicros, 102);
  for (const scope of ["proj_B", null, "proj_C"]) {
    const c = await f.reopen(scope === "proj_C", scope, false);
    const v = c.view();
    assert.equal(v.turns.length, 0);
    assert.equal(v.reportedCents, null);
    assert.equal(v.estimatedMicros, 0);
    assert.equal(v.budgetCents, 1);
    assert.ok(v.exhausted && v.blocked);
    assert.throws(() => c.prepare(prompt(c)));
  }
  assert.equal(f.requests.filter((r) => r.method === "POST").length, 1);
  t.mock.timers.tick(31 * 86400000);
  assert.equal(f.chat.view().budgetCents, 0);
  assert.equal(f.chat.view().blocked, false);
});
test("an interrupted first GPT report stays blocked across projects until comparable coverage", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-18T15:00:00Z") });
  const f = fixture(t, fixtureRequest, true);
  await f.chat.poll();
  await send(f.chat);
  t.mock.timers.tick(86400000);
  f.chat.db.exec("PRAGMA busy_timeout=1");
  const lock = new DatabaseSync(f.chat.db.location()!);
  try {
    lock.exec("BEGIN IMMEDIATE");
    await f.chat.poll();
    assert.equal(f.chat.view().blocked, true);
    const other = await f.reopen(false, "proj_B", false, () => lock.exec("ROLLBACK"));
    assert.ok(other.view().blocked && other.view().discrepancy);
    assert.throws(() => other.prepare(prompt(other)));
    const same = await f.reopen();
    await same.poll();
    assert.equal(same.view().reportedCents, 0);
    assert.equal(same.view().blocked, false);
  } finally {
    lock.close();
  }
});
for (const failure of ["retry at close", "lock through close", "abort update"]) {
  test("GPT gross report conflict survives " + failure, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-18T15:00:00Z") });
    let total = "0.00";
    const f = fixture(
      t,
      async (req) => {
        const r = await fixtureRequest(req);
        if (!req.url.includes("organization/costs")) return r;
        const body = await r.json();
        body.data.at(-1).results[0].amount.value = total;
        return Response.json(body);
      },
      true,
    );
    await f.chat.poll();
    await send(f.chat);
    t.mock.timers.tick(86400000);
    await f.chat.poll();
    assert.equal(f.chat.view().reportedCents, 0);
    const db = f.chat.db;
    db.exec("PRAGMA busy_timeout=1");
    const lock = new DatabaseSync(db.location()!);
    try {
      if (failure === "abort update")
        db.exec("CREATE TEMP TRIGGER stop_pause BEFORE UPDATE OF paused ON billing_gateway_statements BEGIN SELECT RAISE(ABORT,'test'); END");
      else lock.exec("BEGIN IMMEDIATE");
      total = "2.00";
      await f.chat.poll();
      assert.ok(f.chat.view().blocked && f.chat.view().discrepancy);
      assert.equal(db.prepare("select paused from billing_current_statements").get()?.paused, 0);
      if (failure === "abort update") db.exec("DROP TRIGGER stop_pause");
      if (failure === "retry at close") lock.exec("ROLLBACK");
      const other = await f.reopen(false, failure === "abort update" ? project : "proj_B", false, () => {
        if (lock.isTransaction) lock.exec("ROLLBACK");
        const saved = failure !== "lock through close";
        assert.equal(lock.prepare("select paused from billing_current_statements").get()?.paused, Number(saved));
        assert.equal(lock.prepare("select count(*) as n from chat_reporting_open").get()?.n, Number(!saved));
      });
      assert.ok(other.view().blocked && other.view().discrepancy);
      assert.throws(() => other.prepare(prompt(other)));
      const c = await f.reopen(false, null, false);
      assert.ok(c.view().blocked && c.view().discrepancy);
      assert.throws(() => c.prepare(prompt(c)));
      assert.equal(f.requests.filter((r) => r.method === "POST").length, 1);
      total = "0.00";
      const same = await f.reopen();
      await same.poll();
      assert.equal(same.view().blocked, true);
      t.mock.timers.tick(86400000);
      await same.poll();
      assert.equal(same.view().blocked, false);
    } finally {
      lock.close();
    }
  });
}
for (const lastDay of [false, true]) {
  test("conflicting GPT costs persist across restarts for the " + (lastDay ? "prior" : "current") + " month", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(lastDay ? "2026-10-31T15:00:00Z" : "2026-10-18T15:00:00Z") });
    let total = "0.00";
    const f = fixture(
      t,
      async (req) => {
        const r = await fixtureRequest(req);
        if (!req.url.includes("organization/costs")) return r;
        const body = await r.json();
        body.data.at(-1).results[0].amount.value = total;
        return Response.json(body);
      },
      true,
    );
    await f.chat.poll();
    await send(f.chat);
    t.mock.timers.tick(86400000);
    await f.chat.poll();
    await f.chat.poll();
    assert.equal(f.chat.view().blocked, false);
    total = "2.00";
    await f.chat.poll();
    assert.ok(f.chat.view().blocked && f.chat.view().discrepancy);
    const other = await f.reopen(false, "proj_B", false);
    assert.throws(() => other.prepare(prompt(other)));
    const c = await f.reopen();
    await c.poll();
    total = "0.00";
    await c.poll();
    assert.ok(c.view().blocked && c.view().discrepancy);
    assert.throws(() => c.prepare(prompt(c)));
    c.change({ action: "pause", revision: c.view().revision });
    total = "0.03";
    t.mock.timers.tick(86400000);
    await c.poll();
    assert.equal(c.view().discrepancy, lastDay);
    assert.ok(c.view().blocked && c.view().ownerPaused);
    if (!lastDay) assert.equal(c.view().budgetCents, 3);
    assert.equal(f.requests.filter((r) => r.method === "POST").length, 1);
  });
}
test("reporting is opt-in, project-scoped, closed-day only and separate from inference", async (t) => {
  const f = fixture(t, fixtureRequest, true);
  await f.chat.poll();
  assert.ok(f.requests.length > 0);
  for (const req of f.requests) {
    assert.equal(req.headers.get("Authorization"), "Bearer " + admin);
    assert.equal(new URL(req.url).pathname, "/v1/organization/costs");
    assert.equal(new URL(req.url).searchParams.get("project_ids"), project);
  }
  const reports = await openAICosts(project, admin, fixtureRequest, new Date("2025-03-10T06:00:00Z"));
  assert.equal(reports.length, 2);
  assert.equal(reports[1].end, Date.parse("2025-03-10T00:00:00Z"));
  assert.equal(providerStatement(provider, project, reports[0]).month, "2025-02");
  assert.throws(() =>
    openAITransport(project, fixtureRequest).send(new Request("https://example.invalid/v1/responses", { redirect: "error", method: "POST" })),
  );
});
test("stored key stays disabled, separate session loses access immediately after settings change", { skip: process.platform !== "win32" }, (t) => {
  const dir = temp(t);
  const setup = providerSetup(dir);
  const state = setup.change(provider, { provider, action: "save", key, revision: setup.view(provider).revision, ...limits });
  const input = { action: "open-gpt" as const, revision: state.revision, project, admin };
  const access = openAISession(dir, input, true);
  try {
    assert.equal(access.account.enabled, false);
    access.store.withKey(access.account, "inference", (k) => assert.equal(k, key));
    access.store.withKey(access.account, "reporting", (k) => assert.equal(k, admin));
    assert.deepEqual(setup.view(provider), state);
    setup.change(provider, { provider, action: "save", revision: state.revision, ...limits, taskCents: 3 });
    assert.equal(access.store.current(access.account), false);
    assert.throws(() => access.store.withKey(access.account, "inference", () => assert.fail()));
    assert.throws(() => openAISession(dir, input, true));
  } finally {
    access.store.close();
    setup.close();
  }
});
