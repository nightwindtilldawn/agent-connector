import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { MSP_LINE_LIMIT, MspClient, MspRefusal, type MspObject } from "../src/msp-client.ts";

// In-memory streams only. The peer is this test.
function pair(t: TestContext, options?: ConstructorParameters<typeof MspClient>[2]) {
  const input = new PassThrough(),
    output = new PassThrough();
  const sent: MspObject[] = [];
  input.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) if (line) sent.push(JSON.parse(line));
  });
  const client = new MspClient(input, output, options);
  const reasons: string[] = [];
  client.onClosed = (reason) => reasons.push(reason);
  t.after(() => client.close());
  const raw = (text: string) => output.write(text);
  const frame = (fields: object) => raw(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n");
  return { input, output, client, sent, reasons, raw, frame };
}

test("requests carry the envelope, correlate out of order and survive split, CRLF and empty lines", async (t) => {
  const f = pair(t);
  const first = f.client.request("session/list", { limit: 1 }, 1000);
  const second = f.client.request("session/read", { sessionId: "s" }, 1000);
  await setImmediate();
  assert.deepEqual(f.sent, [
    { jsonrpc: "2.0", id: 1, method: "session/list", params: { limit: 1 } },
    { jsonrpc: "2.0", id: 2, method: "session/read", params: { sessionId: "s" } },
  ]);
  assert.equal(f.client.waiting, 2);
  f.raw('\n\r\n{"jsonrpc":"2.0","id":2,');
  f.raw('"result":{"text":"caf');
  // Split inside a multi-byte character.
  const tail = Buffer.from('é"}}\r\n{"jsonrpc":"2.0","id":1,"result":{"n":1},"emittedAtMs":5}\n');
  f.output.write(tail.subarray(0, 1));
  f.output.write(tail.subarray(1));
  assert.deepEqual(await second, { text: "café" });
  assert.deepEqual(await first, { n: 1 });
  assert.equal(f.client.waiting, 0);
  assert.equal(f.client.open, true);
  assert.deepEqual(f.reasons, []);
});

test("notifications arrive in order and a typed refusal keeps the connection open without exposing host text", async (t) => {
  const f = pair(t);
  const seen: unknown[] = [];
  f.client.onNotification = (method, params) => seen.push([method, params]);
  f.frame({ method: "turn/started", params: { turnId: "t" }, emittedAtMs: 1 });
  f.frame({ method: "initialized" });
  const call = f.client.request("turn/start", {}, 1000);
  f.frame({ id: 1, error: { code: -32602, message: "private detail", data: { secret: true } } });
  const error = await call.then(
    () => undefined,
    (e) => e,
  );
  assert.ok(error instanceof MspRefusal);
  assert.equal(error.code, -32602);
  assert.doesNotMatch(error.message + JSON.stringify(error), /private|secret/);
  assert.deepEqual(seen, [
    ["turn/started", { turnId: "t" }],
    ["initialized", {}],
  ]);
  f.client.notify("initialized");
  f.client.notify("x", { a: 1 });
  await setImmediate();
  assert.deepEqual(f.sent.slice(1), [
    { jsonrpc: "2.0", method: "initialized" },
    { jsonrpc: "2.0", method: "x", params: { a: 1 } },
  ]);
  assert.equal(f.client.open, true);
});

test("a host request gets exactly one answer, and an unknown method is refused without closing", async (t) => {
  const f = pair(t);
  f.client.onRequest = (method, params) => (method === "approval/request" ? { received: params.approvalId } : undefined);
  f.frame({ id: 7, method: "approval/request", params: { approvalId: "a" } });
  f.frame({ id: 8, method: "userInput/request", params: {} });
  await setImmediate();
  assert.deepEqual(f.sent, [
    { jsonrpc: "2.0", id: 7, result: { received: "a" } },
    { jsonrpc: "2.0", id: 8, error: { code: -32601, message: "Host method unavailable" } },
  ]);
  assert.equal(f.client.open, true);
});

const malformed: Record<string, string> = {
  "invalid JSON": "{nope}\n",
  "invalid UTF-8": "\u0000",
  "a JSON array": "[]\n",
  "a bare string": '"hello"\n',
  "a missing version": '{"id":1,"result":{}}\n',
  "another version": '{"jsonrpc":"1.0","id":1,"result":{}}\n',
  "an unknown response id": '{"jsonrpc":"2.0","id":2,"result":{}}\n',
  "a string id for an integer request": '{"jsonrpc":"2.0","id":"1","result":{}}\n',
  "a null id": '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse"}}\n',
  "both result and error": '{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":1,"message":"x"}}\n',
  "neither result nor error": '{"jsonrpc":"2.0","id":1}\n',
  "a result that is not an object": '{"jsonrpc":"2.0","id":1,"result":true}\n',
  "an error without a code": '{"jsonrpc":"2.0","id":1,"error":{"message":"x"}}\n',
  "a host request with a string id": '{"jsonrpc":"2.0","id":"a","method":"approval/request","params":{}}\n',
  "a host request with a zero id": '{"jsonrpc":"2.0","id":0,"method":"approval/request","params":{}}\n',
  "a method that is not a string": '{"jsonrpc":"2.0","method":5}\n',
  "positional params": '{"jsonrpc":"2.0","method":"x","params":[1]}\n',
  "a method carrying a result": '{"jsonrpc":"2.0","method":"x","result":{}}\n',
};
for (const [name, text] of Object.entries(malformed)) {
  test("malformed input closes the connection and rejects what is outstanding: " + name, async (t) => {
    const f = pair(t);
    const seen: string[] = [];
    f.client.onNotification = (method) => seen.push(method);
    const call = f.client.request("initialize", {}, 1000);
    if (name === "invalid UTF-8") f.output.write(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
    else f.raw(text);
    // Nothing after the bad frame is interpreted, even in the same chunk.
    f.frame({ id: 1, result: {} });
    f.frame({ method: "late" });
    await assert.rejects(call, /closed before a valid response/);
    assert.equal(f.client.open, false);
    assert.deepEqual(f.reasons, ["malformed"]);
    assert.deepEqual(seen, []);
    await assert.rejects(f.client.request("initialize", {}, 1000), /closed/);
    const before = f.sent.length;
    f.client.notify("initialized");
    await setImmediate();
    assert.equal(f.sent.length, before);
  });
}

test("a line over the limit closes before it is complete, and an oversize request is never written", async (t) => {
  for (const terminated of [false, true]) {
    const f = pair(t, { maxLineBytes: 128 });
    const call = f.client.request("initialize", {}, 1000);
    f.raw('{"jsonrpc":"2.0","id":1,"result":{"pad":"' + "x".repeat(64));
    assert.equal(f.client.open, true);
    f.raw("x".repeat(64) + (terminated ? '"}}\n' : ""));
    await assert.rejects(call, /closed/);
    assert.deepEqual(f.reasons, ["oversize"]);
  }
  const f = pair(t, { maxLineBytes: 128 });
  await assert.rejects(f.client.request("turn/start", { text: "y".repeat(200) }, 1000), /too large/);
  await setImmediate();
  assert.deepEqual(f.sent, []);
  assert.equal(f.client.open, true);
  assert.equal(f.client.waiting, 0);
  // A line of exactly the limit is accepted.
  const exact = '{"jsonrpc":"2.0","method":"n","params":{"p":"' + "z".repeat(128 - 48) + '"}}';
  assert.equal(Buffer.byteLength(exact), 128);
  const seen: string[] = [];
  f.client.onNotification = (method) => seen.push(method);
  f.raw(exact + "\n");
  assert.deepEqual(seen, ["n"]);
  assert.throws(() => new MspClient(new PassThrough(), new PassThrough(), { maxLineBytes: MSP_LINE_LIMIT + 1 }), /line limit/);
  assert.throws(() => new MspClient(new PassThrough(), new PassThrough(), { maxLineBytes: 0 }), /line limit/);
});

test("abort, close, stream end, a write failure and a missed deadline each close once and reject every request", async (t) => {
  const abort = new AbortController();
  const aborted = pair(t, { signal: abort.signal });
  const calls = [aborted.client.request("a", {}, 1000), aborted.client.request("b", {}, 1000)];
  abort.abort();
  abort.abort();
  for (const call of calls) await assert.rejects(call, /closed/);
  assert.deepEqual(aborted.reasons, ["aborted"]);
  aborted.frame({ id: 1, result: {} });
  assert.equal(aborted.client.waiting, 0);

  const already = new AbortController();
  already.abort();
  const never = pair(t, { signal: already.signal });
  await assert.rejects(never.client.request("a", {}, 1000), /closed/);
  await setImmediate();
  assert.deepEqual(never.sent, []);

  const closed = pair(t);
  const open = closed.client.request("a", {}, 1000);
  closed.client.close();
  closed.client.close("again");
  await assert.rejects(open, /closed/);
  assert.deepEqual(closed.reasons, ["closed"]);

  const ended = pair(t);
  const waiting = ended.client.request("a", {}, 1000);
  ended.output.end();
  await assert.rejects(waiting, /closed/);
  assert.deepEqual(ended.reasons, ["ended"]);

  const broken = pair(t);
  const writing = broken.client.request("a", {}, 1000);
  broken.input.destroy(Error("pipe"));
  await assert.rejects(writing, /closed/);
  assert.equal(broken.reasons.length, 1);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = pair(t);
  const late = slow.client.request("a", {}, 50);
  const other = slow.client.request("b", {}, 5000);
  t.mock.timers.tick(49);
  assert.equal(slow.client.open, true);
  t.mock.timers.tick(1);
  await assert.rejects(late, /closed/);
  await assert.rejects(other, /closed/);
  assert.deepEqual(slow.reasons, ["timeout"]);
  await assert.rejects(slow.client.request("c", {}, 0), /closed/);
});

test("a throwing handler closes the connection, and the pending set is bounded", async (t) => {
  const f = pair(t);
  f.client.onNotification = () => {
    throw Error("handler");
  };
  f.frame({ method: "x" });
  assert.deepEqual(f.reasons, ["handler error"]);

  const full = pair(t);
  const calls = Array.from({ length: 64 }, (_, i) => full.client.request("m" + i, {}, 1000));
  await assert.rejects(full.client.request("overflow", {}, 1000), /unavailable/);
  await assert.rejects(full.client.request("invalid", {}, Number.NaN), /unavailable/);
  assert.equal(full.client.open, true);
  full.client.close();
  for (const call of calls) await assert.rejects(call, /closed/);
});

test("a response's settled callback runs where its frame stands, before later frames and before the promise resumes", async (t) => {
  const f = pair(t);
  const order: string[] = [];
  f.client.onNotification = (method) => order.push(method);
  const accepted = f.client.request("turn/start", {}, 1000, (result) => order.push("settled:" + JSON.stringify(result)));
  const refused = f.client.request("turn/cancel", {}, 1000, (result) => order.push("refused:" + String(result)));
  void accepted.then(() => order.push("resumed"));
  const refusal = refused.catch((error) => error);
  // One write: a notice, the result, another notice, the refusal and a last notice.
  f.raw(
    [
      { method: "before" },
      { id: 1, result: { turnId: "t" } },
      { method: "between" },
      { id: 2, error: { code: -32602, message: "private detail" } },
      { method: "after" },
    ]
      .map((fields) => JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n")
      .join(""),
  );
  assert.deepEqual(order, ["before", 'settled:{"turnId":"t"}', "between", "refused:undefined", "after"]);
  assert.deepEqual(await accepted, { turnId: "t" });
  assert.ok((await refusal) instanceof MspRefusal);
  assert.equal(order.at(-1), "resumed");

  // A callback is not called for a connection that closes, and one that throws closes it and still settles the request.
  let called = 0;
  const lost = f.client.request("turn/start", {}, 1000, () => called++);
  const thrown = f.client.request("turn/start", {}, 1000, () => {
    throw Error("handler");
  });
  f.frame({ id: 4, result: {} });
  assert.deepEqual(await thrown, {});
  await assert.rejects(lost, /closed/);
  assert.equal(called, 0);
  assert.deepEqual(f.reasons, ["handler error"]);
});
