// Experiment entry point for the normal stdio relay. Diagnostic records stay local to
// the disposable profile. Neither roots nor notifications are forwarded to the engine.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RootsListChangedNotificationSchema, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { relayServer, RelayClient } from "../../src/relay/relay.ts";
import { workspaceLocation } from "./workspace-script.mjs";

function uriLabel(uri, root) {
  // Do not visit a client-supplied path. Resolve only URL syntax, treating unknown roots as opaque.
  try {
    if (uri.length > 4096) return "oversized";
    const url = new URL(uri);
    if (url.protocol !== "file:" || url.search || url.hash) return "invalid-uri";
    return workspaceLocation(fileURLToPath(url, { windows: true }), root);
  } catch { return "invalid-uri"; }
}

export function rootsRelay(client, root, record) {
  let initialized;
  async function sample() {
    if (!server.getClientCapabilities()?.roots) return { status: "not-advertised" };
    try {
      const { roots } = await server.listRoots({}, { timeout: 2500 });
      if (roots.length > 16) return { status: "oversized" };
      return { status: "ok", roots: roots.map(entry => uriLabel(entry.uri, root)) };
    } catch (error) {
      if (error.code === ErrorCode.RequestTimeout) return { status: "timeout" };
      if (error.code === ErrorCode.MethodNotFound) return { status: "method-not-found" };
      return { status: "error", code: Number.isInteger(error.code) ? error.code : null };
    }
  }
  const server = relayServer({
    listTools: () => client.listTools(),
    async call(name, args, meta) {
      assert.ok(initialized, "Tool call before initialized notification");
      await initialized;
      const reading = await sample();
      const answer = await client.call(name, args, meta);
      assert.ok(answer.ok && /^fixture-result:[a-f0-9-]{36}$/.test(answer.result?.receipt));
      record({ event: "call", receipt: answer.result.receipt, reading });
      return answer;
    },
  });
  server.oninitialized = () => {
    const roots = server.getClientCapabilities()?.roots;
    record({ event: "initialized", rootsAdvertised: !!roots, listChanged: roots?.listChanged ?? null });
    initialized = sample().then(reading => record({ event: "initial-list", reading }));
    return initialized;
  };
  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    assert.ok(initialized);
    record({ event: "list-changed" });
    const reading = await sample();
    record({ event: "after-change", reading });
  });
  return server;
}

if (import.meta.main) {
  const data = process.env.AGENT_CONNECTOR_DATA;
  assert.ok(data && process.env.CLAUDE_CONFIG_DIR === join(dirname(data), "claude") && data === join(dirname(data), "fixture-engine"));
  const root = dirname(data);
  const client = new RelayClient({ client: "claude", sessionEnv: "CLAUDE_CODE_SESSION_ID" });
  const record = event => appendFileSync(join(data, "roots.jsonl"), JSON.stringify(event) + "\n");
  await rootsRelay(client, root, record).connect(new StdioServerTransport());
}
