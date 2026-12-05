import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { rootsRelay } from "./roots-relay.mjs";

test("the observer distinguishes a changed root, an empty successful list and a client without roots", { timeout: 10000 }, async () => {
  for (const supportsRoots of [true, false]) {
    const events = [];
    const receipt = "fixture-result:" + randomUUID();
    const transport = InMemoryTransport.createLinkedPair();
    const initialized = Promise.withResolvers();
    const changed = Promise.withResolvers();
    const server = rootsRelay({
      async call() { return { ok: true, result: { receipt, source: null } }; },
    }, "C:/fixture space", event => {
      events.push(event);
      if (event.event === "initial-list") initialized.resolve(event.reading);
      if (event.event === "after-change") changed.resolve(event.reading);
    });
    const client = new Client({ name: "synthetic", version: "1" }, { capabilities: supportsRoots ? { roots: { listChanged: true } } : {} });
    let roots = [{ uri: "file:///C:/fixture%20space/workspace" }];
    if (supportsRoots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
    try {
      await server.connect(transport[0]);
      await client.connect(transport[1]);
      assert.deepEqual(await initialized.promise, supportsRoots ? { status: "ok", roots: ["A"] } : { status: "not-advertised" });
      if (supportsRoots) {
        roots = [{ uri: "file://localhost/C:/fixture%20space/project-b" }];
        await client.sendRootsListChanged();
        assert.deepEqual(await changed.promise, { status: "ok", roots: ["B"] });
        roots = [];
      }
      await client.callTool({ name: "fixture", arguments: {} });
      assert.deepEqual(events.at(-1), { event: "call", receipt, reading: supportsRoots ? { status: "ok", roots: [] } : { status: "not-advertised" } });
    } finally {
      await client.close();
      await server.close();
    }
  }
});
