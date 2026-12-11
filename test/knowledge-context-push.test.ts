// The engine-pushed context packet (docs/retrieval-and-citations.md#4-codex-delivery-a-genuine-push): its budget covers
// the fixed frame, the store releases a push only to the adapter and a tool delivery only to the agent, and the
// Codex reference role has its own profile, generated loopback only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.ts";
import { codexPilotProfile, createCodexTaskLauncher } from "../src/knowledge/codex-task-launcher.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads, TASK_LIFETIME_MS, type ReadUnitGrant } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";
import { contextText, PUSHED_CONTEXT_FRAME, toolResultText } from "../src/tool-text.ts";

const live = () => true;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function setup(t: TestContext) {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "ac-push-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const db = openDb(join(dir, "test.db"));
  t.after(() => {
    db.close();
    const target = realpathSync.native(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith("ac-push-"));
    rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  });
  const p = new Projects(db).register(workspace);
  assert.ok(p.ok);
  const enrollment = randomUUID(),
    audience = randomUUID(),
    profile = sha("generated reference profile");
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: p.root });
  const curation = new OwnerCuration(db, owner);
  const now = Date.now();
  const store = new ClaudeTaskReads(db, undefined, () => now);
  store.configure(enrollment, { name: "Generated evidence", audience, includeNew: false }, null);
  store.setTrust(profile, null);
  const collection = () => store.view(enrollment).collection!.id;
  const submit = (body: string) => {
    const id = randomUUID();
    curation.change({ action: "submit", enrollment, id, item: id, predecessor: null, body });
    store.classify(enrollment, collection(), [id], true);
    return id;
  };
  const remove = (item: string) => curation.change({ action: "delete", enrollment, id: randomUUID(), item, predecessor: item });
  const authorize = (operations: ReadUnitGrant["operations"] = ["context", "reference"], delivery: "tool" | "push" = "push", budget = 2048) => {
    const g: ReadUnitGrant = {
      unit: randomUUID(),
      enrollment,
      audience,
      profile,
      epoch: store.view(enrollment).epoch!,
      collection: collection(),
      launchedAt: now,
      expiresAt: now + TASK_LIFETIME_MS,
      operations,
      ...(operations.includes("context") && { context: { query: "generated rollout checklist", budget, delivery } }),
    };
    store.grant(g);
    return g;
  };
  /** Releases the unit's packet and hands it to the transport, as the relay's receipt would. */
  const deliver = (g: ReadUnitGrant, handed = true) => {
    const key = randomUUID();
    const packet = store.context(g, key, live)!;
    store.contextTransport(
      g.unit,
      key,
      store.contextAttempt(g.unit, key),
      handed ? "handed" : "unknown",
      packet.entries.map((e) => e.revision),
    );
    return packet;
  };
  const debits = (unit: string) => (db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit) as { n: number }).n;
  return { db, store, submit, remove, authorize, deliver, debits, enrollment };
}

test("a pushed packet's budget covers the frame: the measured text is the frame and the packet, as sent", (t) => {
  const f = setup(t);
  for (let i = 0; i < 6; i++) f.submit(`Generated rollout checklist ${i}: ${"step ".repeat(60)}`);
  const g = f.authorize(["context", "reference"], "push", 1024);
  const packet = f.store.context(g, randomUUID(), live, "adapter")!;
  const text = contextText(packet, "push");
  assert.ok(text.startsWith(`${PUSHED_CONTEXT_FRAME}\n\n`));
  assert.ok(Buffer.byteLength(text, "utf8") <= 1024);
  assert.equal(f.store.contextRecords(g.unit).slot?.bytes, Buffer.byteLength(text, "utf8"));
  // The same records as a tool delivery would fit more: the frame takes its share of the budget.
  const tool = f.authorize(["context", "reference"], "tool", 1024);
  const toolPacket = f.store.context(tool, randomUUID(), live)!;
  assert.ok(Buffer.byteLength(toolResultText(toolPacket), "utf8") <= 1024);
  assert.ok(JSON.stringify(toolPacket.entries.map((e) => e.quote)).length >= JSON.stringify(packet.entries.map((e) => e.quote)).length);
});

test("a push is released only to the adapter, and a tool delivery only to the agent's call", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const push = f.authorize(["context", "reference"], "push");
  assert.equal(f.store.contextDelivery(push.unit), "push");
  const agentKey = randomUUID();
  assert.equal(f.store.context(push, agentKey, live), null, "the agent can't pull a pushed packet");
  assert.ok(f.store.context(push, randomUUID(), live, "adapter"));
  const tool = f.authorize(["context", "reference"], "tool");
  assert.equal(f.store.contextDelivery(tool.unit), "tool");
  assert.equal(f.store.context(tool, randomUUID(), live, "adapter"), null, "the adapter can't push a tool delivery");
  // That refusal is on record, with its initiator and a live grant: R1 reads it as refused, not as never attempted.
  assert.deepEqual(
    f.store.contextRecords(tool.unit).attempts.map((a) => [a.outcome, a.initiator, a.grantLive]),
    [["refused", "adapter", true]],
  );
  assert.deepEqual(
    f.store.contextRecords(push.unit).attempts.map((a) => [a.request === agentKey, a.outcome, a.initiator, a.grantLive]),
    [
      [true, "refused", "agent", true],
      [false, "released", "adapter", true],
    ],
  );
  assert.equal(f.store.contextDelivery(randomUUID()), null);
  assert.throws(() => f.authorize(["context"], "pull" as never));
});

test("the Codex reference role has its own profile, and only the generated loopback recipient", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const store = new ClaudeTaskReads(db);
  const pilot = { packet: { files: [] } as never, memory: "reference" as const };
  const profiles = (["none", "read", "observe", "reference"] as const).map((m) => codexPilotProfile(m, false));
  assert.equal(new Set(profiles).size, 4);
  const modelUrl = "http://127.0.0.1:4555/v1";
  assert.equal(typeof createCodexTaskLauncher({ store, profile: codexPilotProfile("reference", false), modelUrl, pilot }), "function");
  assert.throws(() => createCodexTaskLauncher({ store, profile: codexPilotProfile("reference", true), subscription: true, pilot }), /unavailable/);
  assert.throws(() => createCodexTaskLauncher({ store, profile: codexPilotProfile("read", false), modelUrl, pilot }), /unavailable/);
  // The genuine acceptance runner, and only it, pushes to the subscription recipient; it runs no other pilot role there.
  const argv = process.argv[1];
  process.argv[1] = fileURLToPath(new URL("../experiments/delivery-acceptance/acceptance-check.mjs", import.meta.url));
  try {
    assert.equal(typeof createCodexTaskLauncher({ store, profile: codexPilotProfile("reference", true), subscription: true, pilot }), "function");
    // Never with purchased credits.
    assert.throws(
      () => createCodexTaskLauncher({ store, profile: codexPilotProfile("reference", true), subscription: true, credits: true, pilot }),
      /unavailable/,
    );
    const read = { packet: pilot.packet, memory: "read" as const };
    assert.throws(() => createCodexTaskLauncher({ store, profile: codexPilotProfile("read", true), subscription: true, pilot: read }), /unavailable/);
  } finally {
    process.argv[1] = argv;
  }
  process.argv[1] = fileURLToPath(new URL("../experiments/handoff-pilot/run-pilot.mjs", import.meta.url));
  try {
    assert.throws(() => createCodexTaskLauncher({ store, profile: codexPilotProfile("reference", true), subscription: true, pilot }), /unavailable/);
  } finally {
    process.argv[1] = argv;
  }
});

test("a grant's budget must hold the empty packet as its delivery sends it", (t) => {
  const f = setup(t);
  const empty = (delivery: "tool" | "push") => Buffer.byteLength(contextText({ authorizedEnrollment: f.enrollment, entries: [] }, delivery), "utf8");
  assert.ok(empty("push") > 256, "the push frame alone exceeds the smallest budget");
  assert.throws(() => f.authorize(["context"], "push", 256));
  assert.throws(() => f.authorize(["context"], "push", empty("push") - 1));
  // At exactly the empty envelope a push is granted, and with nothing matching, releases exactly that.
  const g = f.authorize(["context"], "push", empty("push"));
  const packet = f.store.context(g, randomUUID(), live, "adapter")!;
  assert.deepEqual(packet.entries, []);
  assert.equal(f.store.contextRecords(g.unit).slot?.bytes, empty("push"));
  assert.ok(f.authorize(["context"], "tool", 256));
});

test("an adapter can ask whether the unit's grant is still live before sending what was released", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const g = f.authorize(["context"], "push");
  assert.ok(f.store.context(g, randomUUID(), live, "adapter"));
  assert.equal(f.store.unitLive(g.unit), true);
  f.store.revoke(g.unit);
  assert.equal(f.store.unitLive(g.unit), false);
  assert.equal(f.store.unitLive(randomUUID()), false);
});
