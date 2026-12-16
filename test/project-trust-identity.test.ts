import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { claudeIntegration } from "../src/messaging/integrations/claude.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { type OwnerLookup, parseProcessTable } from "../src/messaging/process-tree.ts";

test("automatic Codex project access additionally requires fresh native process evidence on this socket", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const sessionId = randomUUID();
  const principal: AgentSessionPrincipal = { agent: "codex", kind: "agent-session", sessionId, workspace: null, evidence: [], trust: "routing" };
  const context = { integration: "codex", meta: { threadId: sessionId }, connection: { clientPort: 1234, serverPort: 4321, destroyed: false } };
  let pid: OwnerLookup = 10;
  const valid = "10 20 Node.EXE\n20 1 Codex.exe";
  let processes: string | null = valid;
  let disconnect = false;
  const integration = codexIntegration(db, {
    owner: (client, server) => {
      assert.equal(client, context.connection.clientPort);
      assert.equal(server, context.connection.serverPort);
      return pid;
    },
    table: () => {
      if (disconnect) context.connection.destroyed = true;
      return processes === null ? null : parseProcessTable(processes);
    },
  });
  const trust = integration.projectTrust!;
  assert.equal(await trust.verify(principal, context), true);
  assert.equal(await trust.verify(principal, { ...context, connection: undefined }), false);
  for (pid of [null, "unsupported", "unavailable", 0, 11] as const) {
    assert.equal(await trust.verify(principal, context), false);
  }
  pid = 10;
  for (processes of [
    null,
    "",
    "10 20 node.exe",
    "10 20 node.exe\n20 1 other.exe",
    "10 20 node.exe\n20 30 shell.exe\n30 1 codex.exe",
    "10 20 other.exe\n20 1 Codex.exe",
  ]) {
    assert.equal(await trust.verify(principal, context), false);
  }
  processes = valid;
  disconnect = true;
  assert.equal(await trust.verify(principal, context), false);
});

test("Claude requires process corroboration and the original live registry PID even for a named project session", async () => {
  const sessionId = randomUUID();
  const principal: AgentSessionPrincipal = { agent: "claude", kind: "agent-session", sessionId, workspace: null, evidence: [], trust: "corroborated" };
  const context = { integration: "claude", envSessionId: sessionId, connection: { clientPort: 1234, serverPort: 4321, destroyed: false } };
  const live = { pid: 101, sessionId, status: "idle" as const, cwd: "test" };
  let processes = "102 101 node.exe\n101 1 claude.exe";
  let reads = 0;
  const integration = claudeIntegration(undefined, {
    owner: () => 102,
    table: () => {
      reads++;
      return parseProcessTable(processes);
    },
    sessions: () => new Map([[sessionId, live]]),
  });
  const trust = integration.projectTrust!;
  const anchor = { claudePid: 101 };
  assert.equal(await integration.identity!.acceptsSessionBinding!(principal, context, anchor), true);
  assert.equal(await trust.verify(principal, { ...context }, anchor), false);
  assert.equal(await trust.verify(principal, context, anchor), true);
  assert.equal(reads, 1);
  assert.equal(await trust.verify(principal, context, anchor), false);
  assert.equal(await integration.identity!.acceptsSessionBinding!(principal, context, anchor), true);
  assert.equal(await trust.verify({ ...principal, trust: "routing" }, context, anchor), false);
  assert.equal(await integration.identity!.acceptsSessionBinding!(principal, context, anchor), true);
  assert.equal(await trust.verify(principal, context), false);
  for (processes of [
    "102 103 node.exe\n103 101 shell.exe\n101 1 claude.exe",
    "102 101 other.exe\n101 1 claude.exe",
    "102 101 node.exe\n101 1 other.exe",
    "102 101 node.exe",
  ]) {
    // An ancestor still qualifies for Manual, but automatic trust needs the exact direct relationship.
    assert.equal(await integration.identity!.acceptsSessionBinding!(principal, context, anchor), true);
    assert.equal(await trust.verify(principal, context, anchor), false);
  }
  processes = "102 101 node.exe\n101 1 claude.exe";
  assert.equal(await integration.identity!.acceptsSessionBinding!(principal, context, { claudePid: 201 }), false);
  live.pid = 201;
  assert.equal(await integration.identity!.acceptsSessionBinding!(principal, context, anchor), false);
});
