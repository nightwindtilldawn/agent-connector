import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { CLAUDE_MEMORY, ClaudeMemoryAdmission, type ClaudeMemoryRegistration } from "../src/knowledge/claude-admission.ts";
import type { ObservedClaudePeer, observePeer } from "../src/knowledge/claude-peer.ts";
import { registerClaudeMemoryReads } from "../src/knowledge/claude-read-pilot.ts";
import { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";
import { AgentAccess, type AccessSubject } from "../src/messaging/access.ts";
import { AgentTools, type ToolCall } from "../src/messaging/agent-tools.ts";
import { isUnavailable } from "../src/messaging/integration.ts";
import { runRelay } from "../src/relay/relay.ts";

function setup() {
  let now = Date.now();
  let live = true;
  let epoch = 0;
  const reference = { sessionId: randomUUID(), workspace: "C:\\fixture\\A", harnessPid: 11, harnessStart: "100", relayPid: 12, relayStart: "101" };
  const reg: ClaudeMemoryRegistration = {
    reference,
    unit: randomUUID(),
    profile: "a".repeat(64),
    audience: randomUUID(),
    configDir: "C:\\fixture\\private",
    launchedAt: now,
    expiresAt: now + 90_000,
    live: () => live,
  };
  const access: Pick<AgentAccess, "check" | "epoch"> = {
    check: () => ({ ok: true }),
    epoch(subjects: readonly AccessSubject[]) {
      assert.equal(subjects.length, 4);
      return epoch;
    },
  };
  let peer: ObservedClaudePeer = { ...reference, workspace: null, depth: 1 };
  let wait = Promise.resolve();
  let missing = false;
  let observations = 0;
  const observe: typeof observePeer = async (_socket, candidates, placementRequired) => {
    observations++;
    await wait;
    assert.equal(placementRequired, false);
    assert.deepEqual(candidates, [{ pid: reference.harnessPid, configDir: reg.configDir }]);
    if (missing) throw Error("Synthetic unavailable");
    return peer;
  };
  const admission = new ClaudeMemoryAdmission(access, { observePeer: observe, now: () => now });
  const socket = { localPort: 31000, remotePort: 31001, destroyed: false };
  const call: ToolCall = {
    integration: CLAUDE_MEMORY,
    principal: { kind: "agent-session", agent: CLAUDE_MEMORY, trust: "corroborated", sessionId: reference.sessionId, workspace: null, evidence: [] },
    peer: socket,
    meta: { claimed: reference.sessionId },
    idempotencyKey: randomUUID(),
    args: { sessionId: reference.sessionId, unit: reg.unit },
    grantExpiresAt: now + 90_000,
    transportCurrent: () => true,
  };
  return {
    admission,
    call,
    socket,
    reg,
    access,
    observe,
    observations: () => observations,
    clock: (ms: number) => {
      now += ms;
    },
    endChild: () => {
      live = false;
    },
    bump: () => {
      epoch++;
    },
    change: (p: Partial<ObservedClaudePeer>) => {
      peer = { ...peer, ...p };
    },
    missing: (flag: boolean) => {
      missing = flag;
    },
    wait: (p: Promise<void>) => {
      wait = p;
    },
  };
}

test("Claude memory admission is ephemeral, exact-lifetime and independent of claimed identity or cwd", async () => {
  const f = setup();
  const read = () => f.admission.atEffect(f.call, (p) => p.stillCurrent() && p.unit);
  assert.equal(await read(), null);
  f.admission.register(f.reg);
  assert.equal(await read(), f.reg.unit);
  const original = f.reg.reference;
  for (const change of [
    { relayPid: 19 },
    { relayStart: "200" },
    { harnessStart: "99" },
    { harnessPid: 23 },
    { depth: 2 },
    { harnessPid: 24, sessionId: randomUUID(), workspace: original.workspace },
  ]) {
    f.change(change);
    assert.equal(await read(), null);
    f.change({ ...original, depth: 1 });
  }
  f.missing(true);
  assert.equal(await read(), null);
  f.missing(false);
  f.change({ workspace: "C:\\fixture\\B" });
  assert.equal(await read(), f.reg.unit);
  assert.equal(await new ClaudeMemoryAdmission(f.access, { observePeer: f.observe }).atEffect(f.call, () => true), null);
  f.change({ sessionId: randomUUID() }); // same harness after a native session reset
  assert.equal(await read(), null);
  f.change(original);
  assert.equal(await read(), null);
  assert.throws(() => f.admission.register({ ...f.reg, unit: randomUUID(), reference: { ...original, sessionId: randomUUID() } }));
});

test("reads withdrawn during the final peer observation leave one content-free denial each", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const f = setup();
  const tools = new AgentTools();
  registerClaudeMemoryReads(tools, f.admission, new ClaudeTaskReads(db));
  f.admission.register(f.reg);
  const gate = Promise.withResolvers<void>();
  f.wait(gate.promise);
  const search = tools.get("memory_search")!.run({ ...f.call, args: { query: "private search text" } });
  const read = tools.get("memory_get_source")!.run({ ...f.call, args: { revision: randomUUID(), digest: "f".repeat(64) } });
  assert.equal(f.observations(), 2);
  f.admission.end(f.reg.unit);
  gate.resolve();
  assert.deepEqual(await Promise.all([search, read]), [null, null]);
  const rows = db.prepare("SELECT actor,action,subject,outcome,reason FROM audit_log ORDER BY action").all();
  assert.deepEqual(
    rows.map((row) => ({ ...row, actor: JSON.parse(String(row.actor)) })),
    ["read", "search"].map((action) => ({
      actor: { kind: "system", component: "knowledge-read" },
      action,
      subject: null,
      outcome: "unavailable",
      reason: null,
    })),
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_read_debits").get()?.n, 0);
});

test("two pending observations cannot authorize after revocation, stop, transport loss or expiry", async () => {
  for (const stop of ["access-epoch", "unit", "reset", "expiry", "socket", "grant", "child", "subject"]) {
    const f = setup();
    f.admission.register(f.reg);
    assert.equal(await f.admission.atEffect(f.call, () => true), true);
    const gate = Promise.withResolvers<void>();
    f.wait(gate.promise);
    const pending = [f.admission.atEffect(f.call, () => true), f.admission.atEffect(f.call, () => true)];
    assert.equal(f.observations(), 3);
    if (stop === "access-epoch") f.bump(); // e.g. a different process revoked and restored the scoped subject
    if (stop === "unit") f.admission.end(f.reg.unit);
    if (stop === "reset") f.admission.reset();
    if (stop === "expiry") f.clock(90_000);
    if (stop === "socket") f.socket.destroyed = true;
    if (stop === "grant") f.call.transportCurrent = () => false;
    if (stop === "child") f.endChild();
    if (stop === "subject") f.admission.revokeSubject({ kind: "session", agent: "claude", sessionId: f.reg.reference.sessionId });
    gate.resolve();
    assert.deepEqual(await Promise.all(pending), [null, null], stop);
  }
  const f = setup();
  f.admission.register(f.reg);
  const proof = await f.admission.atEffect(f.call, (value) => value.stillCurrent);
  assert.ok(proof);
  assert.equal(proof(), false, "effect proof cannot be retained");
});

test("private Claude transport resolves only observed calls and declares no messaging or delivery capability", async () => {
  const f = setup();
  const transport = f.admission.integration();
  assert.deepEqual(transport.tools, ["memory_search", "memory_get_source"]);
  assert.equal(transport.sessions?.list, undefined);
  assert.equal(transport.delivery, undefined);
  const identity = transport.identity!;
  const context = { integration: CLAUDE_MEMORY, envSessionId: randomUUID(), connection: { clientPort: 31001, serverPort: 31000, destroyed: false } };
  assert.equal((await identity.resolve(context)).ok, false);
  f.admission.register(f.reg);
  const resolved = await identity.resolve(context);
  assert.ok(resolved.ok);
  assert.equal(resolved.principal.sessionId, f.reg.reference.sessionId);
  assert.equal(resolved.principal.agent, CLAUDE_MEMORY);
  assert.equal(await identity.stillMatches(resolved.principal, resolved.anchor, context), true);
  assert.equal(await identity.stillMatches(resolved.principal, { unit: randomUUID() }, context), false);
  f.missing(true);
  assert.ok(isUnavailable(await identity.stillMatches(resolved.principal, resolved.anchor, context)));
  assert.equal(await f.admission.atEffect({ ...f.call, integration: "claude" }, () => true), null);
  assert.equal(await f.admission.atEffect({ ...f.call, principal: { ...f.call.principal, agent: "codex" } }, () => true), null);
});

test("private relay refuses unexpected provider credentials before starting stdio", async (t) => {
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = "synthetic-value";
    await assert.rejects(runRelay({ client: CLAUDE_MEMORY }), { message: "The private memory relay cannot start with provider credentials." });
    delete process.env[key];
  }
});

test("a second ledger writer's revoke and restore blocks a pending disclosure and subsequent binds", async (t) => {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "ac-memory-revoke-"));
  const path = join(dir, "ledger.db");
  const db = openDb(path);
  const writer = openDb(path);
  t.after(() => {
    writer.close();
    db.close();
    const target = realpathSync.native(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith("ac-memory-revoke-"));
    rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  });
  const external = new AgentAccess(writer);
  for (const agent of ["claude", CLAUDE_MEMORY]) {
    for (const kind of ["integration", "session"] as const) {
      const f = setup();
      const access = new AgentAccess(db);
      const admission = new ClaudeMemoryAdmission(access, { now: () => f.reg.launchedAt, observePeer: f.observe });
      admission.register(f.reg);
      assert.equal(await admission.atEffect(f.call, () => true), true);
      const gate = Promise.withResolvers<void>();
      f.wait(gate.promise);
      const pending = admission.atEffect(f.call, () => true);
      assert.equal(f.observations(), 2);
      const subject = kind === "integration" ? { kind, integration: agent } : { kind, agent, sessionId: f.reg.reference.sessionId };
      assert.ok(external.revoke(subject));
      assert.ok(external.restore(subject));
      assert.ok(access.check({ ...f.call.principal, agent }, agent).ok);
      gate.resolve();
      assert.equal(await pending, null);
      assert.equal(await admission.atEffect(f.call, () => true), null);
      const identity = admission.integration().identity!;
      const context = { integration: CLAUDE_MEMORY, connection: { clientPort: 31001, serverPort: 31000, destroyed: false } };
      assert.equal((await identity.resolve(context)).ok, false);
    }
  }
});

test("the observation tool exists only when the engine enables it, and its denials are content-free", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const f = setup();
  const readOnly = new AgentTools();
  registerClaudeMemoryReads(readOnly, f.admission, new ClaudeTaskReads(db));
  assert.equal(readOnly.get("memory_propose"), undefined);
  assert.deepEqual(f.admission.integration().tools, ["memory_search", "memory_get_source"]);
  const admission = new ClaudeMemoryAdmission(f.access, { observePeer: f.observe, now: () => f.reg.launchedAt, proposals: true });
  assert.deepEqual(admission.integration().tools, ["memory_search", "memory_get_source", "memory_propose"]);
  const tools = new AgentTools();
  registerClaudeMemoryReads(tools, admission, new ClaudeTaskReads(db), { proposals: true });
  const propose = tools.get("memory_propose")!;
  admission.register(f.reg);
  const finding = { revision: randomUUID(), digest: "f".repeat(64), start: 0, end: 4 };
  // The store holds no grant for this unit: the call is admitted by the transport and refused by the store.
  assert.equal(await propose.run({ ...f.call, args: finding }), null);
  // Invalid arguments are refused after admission, so the call is counted and denied without its content.
  assert.equal(await propose.run({ ...f.call, args: { ...finding, note: "private synthetic text" } }), null);
  assert.equal(await propose.run({ ...f.call, integration: "claude", args: finding }), null);
  admission.end(f.reg.unit);
  assert.equal(await propose.run({ ...f.call, args: finding }), null);
  const rows = db.prepare("SELECT actor,action,subject,outcome,reason FROM audit_log ORDER BY id").all();
  assert.deepEqual(
    rows.map((row) => ({ ...row, actor: JSON.parse(String(row.actor)) })),
    [f.reg.unit, f.reg.unit, null].map((subject) => ({
      actor: { kind: "system", component: "knowledge-propose" },
      action: "propose",
      subject,
      outcome: "unavailable",
      reason: null,
    })),
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_candidates").get()?.n, 0);
});

test("only the pilot engine's admission lists the case tools", () => {
  const access = { check: () => true, epoch: () => 0 } as never;
  assert.deepEqual(new ClaudeMemoryAdmission(access).integration().tools, ["memory_search", "memory_get_source"]);
  assert.deepEqual(new ClaudeMemoryAdmission(access, { proposals: true }).integration().tools, ["memory_search", "memory_get_source", "memory_propose"]);
  assert.deepEqual(new ClaudeMemoryAdmission(access, { proposals: true, cases: true }).integration().tools, [
    "case_list",
    "case_read",
    "memory_search",
    "memory_get_source",
    "memory_propose",
  ]);
});

test("each distinct call of a bound unit gets its position at the boundary; a same-key retry keeps it, and a new unit starts over", async () => {
  const f = setup();
  f.admission.register(f.reg);
  const position = (key: string) => f.admission.atEffect({ ...f.call, idempotencyKey: key }, (p) => p.position);
  assert.equal(await position("case-list"), 0);
  assert.equal(await position("memory-context"), 1);
  assert.equal(await position("case-list"), 0, "the relay's retry of one call is one logical call");
  assert.equal(await position("memory-search"), 2);
  // Another unit counts its own calls from zero.
  const other = setup();
  other.admission.register(other.reg);
  assert.equal(await other.admission.atEffect({ ...other.call, idempotencyKey: "memory-context" }, (p) => p.position), 0);
});

test("an authenticated call with invalid arguments still takes its position, and a rejected context call is recorded", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const f = setup();
  const store = new ClaudeTaskReads(db);
  const tools = new AgentTools();
  registerClaudeMemoryReads(tools, f.admission, store, { context: true });
  f.admission.register(f.reg);
  const call = (name: string, args: Record<string, unknown>, key = randomUUID()) => tools.get(name)!.run({ ...f.call, idempotencyKey: key, args });
  assert.equal(await call("memory_search", {}), null, "invalid: no query");
  const rejected = randomUUID();
  assert.equal(await call("memory_context", { query: "steer the selection" }, rejected), null);
  const valid = randomUUID();
  assert.equal(await call("memory_context", {}, valid), null, "no context grant for this unit: refused by the store");
  assert.deepEqual(
    store.contextRecords(f.reg.unit).attempts.map((a) => [a.request, a.position, a.outcome]),
    [
      [rejected, 1, "rejected-arguments"],
      [valid, 2, "refused"],
    ],
  );
});
