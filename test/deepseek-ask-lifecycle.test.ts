// A real plugin against a scripted Harness and a disposable channel. The clock can stop without stopping the plugin.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CHECK_IN_LIFETIME_MS } from "../src/claude-channel.ts";
import { DeepSeekAsks } from "../src/deepseek-asks.ts";
import { Requests } from "../src/requests.ts";

const plugin = await import(new URL("../deepseek-plugin/agent-connector.mjs", import.meta.url).href);
const DAY = 24 * 60 * 60_000;
const session = "session-1";
const question = { id: "q", question: "Which?", options: [{ label: "Tea" }, { label: "Coffee" }] };
const decision = { kind: "answer" as const, answers: { "Which?": { selected: ["Tea"] } } };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ac-asks-"));
  const asks = join(dir, "asks");
  const check = join(dir, "sessions", session + ".json");
  const time = { now: 100_000 };
  const now = () => time.now;
  const hosts: Array<{ stop(): void }> = [];
  t.after(() => {
    for (const h of hosts) h.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  function start() {
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
    const ctx = {
      agents: { list: () => [{ id: session }] },
      on: (name: string, fn: (...args: any[]) => Promise<unknown>) => handlers.set(name, fn),
    };
    const host = plugin.start(ctx, dir, { host: 42, now, checkInMs: DAY, promptPollMs: DAY });
    hosts.push(host);
    function ask(kind: "question" | "approval" = "question", signal?: AbortSignal) {
      const harness = Promise.withResolvers<unknown>();
      const input = { agent: { id: session }, questions: [question], toolName: "read", signal };
      const result = handlers.get(kind === "question" ? "user-questions/request" : "approval/request")!(input, () => harness.promise);
      return { harness, result };
    }
    return { host, ask, dispose: () => handlers.get("agent/disposed")!({ agent: { id: session } }) };
  }
  function scan() {
    const requests = new Requests();
    const reader = new DeepSeekAsks(dir, requests, now);
    const tick = (passStarted = now()) => reader.tick(passStarted);
    tick();
    return { requests, tick };
  }
  const file = () => join(asks, readdirSync(asks).find((n) => n.endsWith(".json"))!);
  const answered = () => readdirSync(asks).some((n) => n.endsWith(".answer"));
  return { dir, time, start, scan, file, answered, check, asks };
}

function readonlyCard(requests: Requests, state: string) {
  assert.equal(requests.waiting().length, 0);
  assert.equal(requests.waitingSessions().size, 0);
  const cards = requests.cards();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].delivery?.state, state);
  assert.ok(cards[0].delivery?.reason);
  assert.equal(cards[0].delivery?.retryable, undefined);
  assert.equal(requests.get(cards[0].id), undefined);
  assert.match(requests.decide(cards[0].id, decision)!, /no longer waiting/);
  assert.ok(!("input" in cards[0]));
}

test("a fresh host check-in during a scan keeps the original approval and cannot authorize a future request", async (t) => {
  const f = setup(t);
  const { host, ask } = f.start();
  const { result } = ask("approval");
  const { tick, requests } = f.scan();
  const card = requests.list()[0].id;
  const start = f.time.now;
  f.time.now++;
  host.tick();
  tick(start);
  assert.equal(requests.list()[0]?.id, card);
  const current = readFileSync(f.check, "utf8");
  writeFileSync(f.check, JSON.stringify({ ...JSON.parse(current), at: f.time.now + 1 }));
  assert.ok(requests.decide(card, { kind: "allow" }));
  assert.equal(f.answered(), false);
  writeFileSync(f.check, current);
  assert.equal(requests.decide(card, { kind: "allow" }), undefined);
  host.tick();
  assert.equal(await result, "allowed-once");
});

test("an interrupted plugin check-in preserves the card only while its last proof is fresh and never authorizes an answer", (t) => {
  const f = setup(t);
  const { host, ask } = f.start();
  ask();
  const { tick, requests } = f.scan();
  const card = requests.list()[0].id;
  writeFileSync(f.check, "{");
  tick();
  assert.equal(requests.list()[0]?.id, card);
  assert.ok(requests.decide(card, decision));
  assert.equal(f.answered(), false);
  host.tick();
  tick();
  assert.equal(requests.list()[0]?.id, card);
  writeFileSync(f.check, "{");
  f.time.now += CHECK_IN_LIFETIME_MS;
  tick();
  readonlyCard(requests, "uncertain");
});

test("a submitted answer keeps its read-only receipt through a partial heartbeat until the proof expires", (t) => {
  const f = setup(t);
  f.start().ask();
  const { tick, requests } = f.scan();
  assert.equal(requests.decide(requests.list()[0].id, decision), undefined);
  readonlyCard(requests, "queued");
  const id = requests.cards()[0].id;
  writeFileSync(f.check, "{");
  tick();
  readonlyCard(requests, "queued");
  assert.equal(requests.cards()[0].id, id);
  f.time.now += CHECK_IN_LIFETIME_MS;
  tick();
  readonlyCard(requests, "uncertain");
});

test("a silent host cannot take a stale decision. A genuine long wait recovers even after scanner restart", async (t) => {
  const f = setup(t);
  const { host, ask } = f.start();
  const { result } = ask();
  const first = f.scan();
  const stale = first.requests.list()[0].id;
  f.time.now += CHECK_IN_LIFETIME_MS + 1;
  assert.ok(first.requests.decide(stale, decision), "recheck between scans");
  assert.equal(f.answered(), false);
  first.tick();
  readonlyCard(first.requests, "uncertain");
  const restarted = f.scan();
  readonlyCard(restarted.requests, "uncertain");
  f.time.now += 60 * DAY;
  restarted.tick();
  assert.equal(restarted.requests.waiting().length, 0);
  assert.ok(existsSync(f.file()));
  host.tick();
  restarted.tick();
  const current = restarted.requests.list()[0].id;
  assert.notEqual(current, stale);
  assert.equal(restarted.requests.decide(current, decision), undefined);
  readonlyCard(restarted.requests, "queued");
  const third = f.scan();
  readonlyCard(third.requests, "queued");
  host.tick();
  assert.deepEqual(await result, { answers: [{ id: "q", selected: ["Tea"] }] });
  third.tick();
  readonlyCard(third.requests, "delivered");
  f.time.now += 60_000;
  third.tick();
  assert.deepEqual(third.requests.cards(), []);
});

test("a replacement plugin with the same host PID and session cannot renew a previous approval", async (t) => {
  const f = setup(t);
  const old = f.start();
  old.ask("approval");
  const { tick, requests } = f.scan();
  const original = requests.list()[0].id;
  const fresh = f.start();
  old.host.tick();
  assert.ok(requests.decide(original, { kind: "allow" }));
  tick();
  readonlyCard(requests, "uncertain");
  const { result } = fresh.ask("approval");
  old.host.stop();
  tick();
  assert.equal(requests.list().length, 1);
  assert.equal(requests.decide(requests.list()[0].id, { kind: "deny" }), undefined);
  fresh.host.tick();
  assert.equal(await result, "rejected");
});

for (const reason of ["cancel", "dispose"]) {
  test(`a native ${reason} retires the request even when the Harness UI never settles`, (t) => {
    const f = setup(t);
    const { host, ask, dispose } = f.start();
    const controller = new AbortController();
    ask("approval", controller.signal);
    const { requests, tick } = f.scan();
    const id = requests.list()[0].id;
    if (reason === "cancel") controller.abort();
    else dispose();
    host.tick();
    assert.ok(requests.decide(id, { kind: "allow" }));
    tick();
    assert.deepEqual(requests.cards(), []);
    assert.equal(f.answered(), false);
  });
}

test("a host without a Harness window still receives and confirms an answer", async (t) => {
  const f = setup(t);
  const { host, ask } = f.start();
  const { requests, tick } = f.scan();
  const { harness, result } = ask();
  harness.reject(Object.assign(new Error("no window"), { code: "NO_PROVIDER" }));
  await setImmediate();
  tick();
  assert.equal(requests.decide(requests.list()[0].id, decision), undefined);
  host.tick();
  assert.deepEqual(await result, { answers: [{ id: "q", selected: ["Tea"] }] });
  tick();
  readonlyCard(requests, "delivered");
});

test("a published answer that loses to a Harness decision never gets a positive receipt", async (t) => {
  const f = setup(t);
  const { ask } = f.start();
  const { harness, result } = ask("approval");
  const { requests, tick } = f.scan();
  assert.equal(requests.decide(requests.list()[0].id, { kind: "allow" }), undefined);
  harness.resolve("rejected");
  assert.equal(await result, "rejected");
  tick();
  readonlyCard(requests, "uncertain");
});

test("a changed request cannot be approved under the old card or revived by the unchanged heartbeat", (t) => {
  const f = setup(t);
  const { host, ask } = f.start();
  ask("approval");
  const { requests, tick } = f.scan();
  const id = requests.list()[0].id;
  const file = f.file();
  const original = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), toolName: "write" }));
  assert.ok(requests.decide(id, { kind: "allow" }));
  assert.equal(f.answered(), false);
  host.tick();
  tick();
  readonlyCard(requests, "uncertain");
  readonlyCard(f.scan().requests, "uncertain");
  writeFileSync(file, original);
  tick();
  assert.equal(requests.list().length, 1);
  assert.notEqual(requests.list()[0].id, id);
});

test("a host that exits after publication leaves an uncertain receipt without a retry", (t) => {
  const f = setup(t);
  f.start().ask();
  const { requests, tick } = f.scan();
  const id = requests.list()[0].id;
  assert.equal(requests.decide(id, decision), undefined);
  readonlyCard(requests, "queued");
  f.time.now += CHECK_IN_LIFETIME_MS + 1;
  tick();
  readonlyCard(requests, "uncertain");
  readonlyCard(f.scan().requests, "uncertain");
  assert.ok(f.answered());
});

test("answering in the Harness retires the pending request without claiming that an owner answer was consumed", async (t) => {
  const f = setup(t);
  const { ask } = f.start();
  const { harness, result } = ask();
  const { requests, tick } = f.scan();
  const id = requests.list()[0].id;
  harness.resolve({ answers: [] });
  await result;
  assert.ok(requests.decide(id, decision));
  tick();
  assert.deepEqual(requests.cards(), []);
  assert.equal(f.answered(), false);
});

test("legacy requests require a current host match, preserve long waits and never infer delivery from disappearance", (t) => {
  const f = setup(t);
  mkdirSync(f.asks);
  mkdirSync(join(f.dir, "sessions"));
  const ask = { id: "old", kind: "question", sessionId: session, at: 1, host: 42, questions: [question] };
  writeFileSync(join(f.asks, "old.json"), JSON.stringify(ask));
  f.time.now += 60 * DAY;
  const { requests, tick } = f.scan();
  readonlyCard(requests, "uncertain");
  const checkIn = (host: number) => writeFileSync(f.check, JSON.stringify({ host, at: f.time.now, client: "deepseek-harness" }));
  checkIn(43);
  tick();
  readonlyCard(requests, "uncertain");
  checkIn(42);
  tick();
  assert.equal(requests.decide(requests.list()[0].id, decision), undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(f.asks, "old.answer"), "utf8")), { answers: [{ id: "q", selected: ["Tea"] }] });
  readonlyCard(requests, "queued");
  rmSync(join(f.asks, "old.answer"));
  rmSync(join(f.asks, "old.json"));
  tick();
  readonlyCard(requests, "uncertain");
});
