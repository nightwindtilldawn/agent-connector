import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { checkLifecycle } from "../experiments/provider-qualification/acp-lifecycle.ts";

const workspace = process.cwd();
const evidence = {
  opened: (result: Record<string, unknown>) => result.cwd === workspace,
  closed: (result: Record<string, unknown>) => result.closed === true,
  notice: (method: string) => method === "progress",
};
function fixture(change?: (step: number, frame: string, requestId: string) => string) {
  const input = new PassThrough(),
    output = new PassThrough();
  const methods: string[] = [];
  input.on("data", (chunk: Buffer) => {
    const { id: requestId, method, params } = JSON.parse(chunk.toString());
    const id = methods.push(method);
    if (method === "session/new") assert.deepEqual(params, { cwd: workspace, mcpServers: [] });
    if (method === "session/close") assert.deepEqual(params, { sessionId: "new-" + (id - 1) });
    const result =
      id === 1
        ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
        : id % 2 === 0
          ? { sessionId: "new-" + id, cwd: workspace }
          : { closed: true };
    const original = JSON.stringify({ jsonrpc: "2.0", id: requestId, result }) + "\n";
    const frame = change?.(id, original, requestId) ?? original;
    output.write(frame.slice(0, 5));
    output.write(frame.slice(5));
  });
  return { methods, run: (ms = 1000) => checkLifecycle(input, output, workspace, evidence, ms) };
}

test("offline qualification opens and closes two fresh sessions using only lifecycle methods", async () => {
  const f = fixture((_, frame) => '{"jsonrpc":"2.0","method":"progress","params":{}}\n' + frame);
  await f.run();
  assert.deepEqual(f.methods, ["initialize", "session/new", "session/close", "session/new", "session/close"]);
});
test("a burst of predicted replies at initialize cannot certify later opens or closes", async () => {
  const f = fixture((step, first) => {
    if (step !== 1) return "";
    return (
      first +
      [2, 3, 4, 5]
        .map((id) => JSON.stringify({ jsonrpc: "2.0", id, result: id % 2 === 0 ? { sessionId: "new-" + id, cwd: workspace } : { closed: true } }) + "\n")
        .join("")
    );
  });
  await assert.rejects(f.run(), /Unexpected ACP response/);
  assert.deepEqual(f.methods, ["initialize", "session/new"]);
});
for (const [label, at, frame] of [
  ["missing close capability", 1, '{"id":1,"result":{"protocolVersion":1}}'],
  ["wrong id", 2, '{"id":5,"result":{}}'],
  ["wrong workspace", 2, '{"id":2,"result":{"sessionId":"different","cwd":"elsewhere"}}'],
  ["unexpected permission callback", 2, '{"id":2,"method":"session/request_permission","params":{}}'],
  ["unapproved notification", 2, '{"method":"session/update","params":{}}'],
  ["unconfirmed close", 3, '{"id":3,"result":{}}'],
  ["reused identity", 4, JSON.stringify({ id: 4, result: { sessionId: "new-2", cwd: workspace } })],
  ["oversized frame", 2, " ".repeat(262145)],
  ["malformed response", 2, "{"],
] as const) {
  test("offline qualification stops on " + label, async () => {
    const f = fixture((step, original, requestId) =>
      step === at ? frame.replace('"id":' + at, '"id":' + JSON.stringify(requestId)).replace("{", '{"jsonrpc":"2.0",') + "\n" : original,
    );
    await assert.rejects(f.run());
    assert.equal(f.methods.length, at);
  });
}
test("offline qualification bounds a stalled startup", async () => {
  const f = fixture(() => "");
  await assert.rejects(f.run(30), /timed out/);
  assert.deepEqual(f.methods, ["initialize"]);
});

test("provider errors stay private and end the check before another request", async () => {
  const f = fixture((step, original, id) =>
    step === 2 ? JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "private fixture" } }) + "\n" : original,
  );
  await assert.rejects(f.run(), { message: "Session creation refused" });
  assert.deepEqual(f.methods, ["initialize", "session/new"]);
});
