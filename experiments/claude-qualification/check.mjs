// Inspect the released resolver with a real local socket and a synthetic session registry.
// Run on Windows with Node 24+. No running Claude instance or Connector engine is needed.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { claudeIdentity } from "../../src/messaging/integrations/claude.ts";
import { connectionOwnerAsync, processTableAsync } from "../../src/messaging/process-tree.ts";

assert.equal(process.platform, "win32", "This probe needs Windows process and socket observations.");
const session = { sessionId: "qualification-fixture", pid: process.pid, cwd: "fixture-workspace", status: "idle" };
const reads = { connectionOwner: 0, processTable: 0, registry: 0 };
const resolver = claudeIdentity({
  owner(clientPort, serverPort) {
    reads.connectionOwner++;
    return connectionOwnerAsync(clientPort, serverPort);
  },
  table() {
    reads.processTable++;
    return processTableAsync();
  },
  sessions() {
    reads.registry++;
    return new Map([[session.sessionId, session]]);
  },
});

const server = createServer();
let client;
let peer;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const accepted = once(server, "connection");
  client = createConnection(server.address().port, "127.0.0.1");
  await once(client, "connect");
  [peer] = await accepted;
  const context = { integration: "claude", connection: { clientPort: peer.remotePort, serverPort: peer.localPort } };
  const bound = await resolver.resolve(context);
  assert.ok(bound.ok, bound.reason);
  assert.equal(bound.principal.sessionId, session.sessionId);
  const bindReads = { ...reads };
  const match = await resolver.stillMatches(bound.principal, bound.anchor, context);
  const recheckReads = {
    connectionOwner: reads.connectionOwner - bindReads.connectionOwner,
    processTable: reads.processTable - bindReads.processTable,
    registry: reads.registry - bindReads.registry,
  };
  console.log(JSON.stringify({ trust: bound.principal.trust, bindReads, match, recheckReads }, null, 2));
  assert.equal(match, true, "The original synthetic session should still match.");
} finally {
  client?.destroy();
  peer?.destroy();
  server.close();
}
