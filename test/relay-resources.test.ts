import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, type JSONRPCMessage, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { RelayClient, relayServer } from "../src/relay/relay.ts";

test("the messaging relay advertises no resources and rejects direct resource requests", { timeout: 5000 }, async (t) => {
  const engine = new RelayClient({ client: "grok-acp" }, {});
  const list = t.mock.method(engine, "listTools", async () => []);
  const call = t.mock.method(engine, "call", async () => {
    throw Error("Unexpected tool call");
  });
  const server = relayServer(engine);
  const [wire, remote] = InMemoryTransport.createLinkedPair();
  t.after(() => server.close());
  await server.connect(remote);
  await wire.start();
  // Send the wire requests even though a conforming SDK client could
  // decline them locally when it sees the missing capability.
  let id = 0;
  async function request(method: string, params: Record<string, unknown>) {
    const response = Promise.withResolvers<JSONRPCMessage>();
    wire.onmessage = (message) => {
      if ("id" in message && message.id === id) response.resolve(message);
    };
    await wire.send({ jsonrpc: "2.0", id: ++id, method, params });
    return response.promise;
  }
  const hello = await request("initialize", {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  });
  assert.ok("result" in hello);
  const capabilities = hello.result.capabilities as Record<string, unknown>;
  assert.ok(capabilities.tools);
  assert.equal(Object.hasOwn(capabilities, "resources"), false);
  await wire.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  for (const method of ["resources/list", "resources/templates/list", "resources/read", "resources/subscribe", "resources/unsubscribe"]) {
    const reply = await request(method, method.endsWith("/list") ? {} : { uri: "fixture://note" });
    assert.ok("error" in reply, method);
    assert.equal(reply.error.code, ErrorCode.MethodNotFound, method);
  }
  assert.equal(list.mock.callCount(), 0);
  assert.equal(call.mock.callCount(), 0);
  assert.ok("result" in (await request("tools/list", {})));
  assert.equal(list.mock.callCount(), 1);
});
