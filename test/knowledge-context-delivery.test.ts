// Post-admission context delivery (docs/post-admission-delivery.md): the store's one-packet slot, deterministic
// selection, release-time revalidation and the content-free delivery records. Generated data only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { memoryContext } from "../src/knowledge/memory-operations.ts";
import { toolResultText } from "../src/tool-text.ts";
import { ClaudeTaskReads, contextTerms, TASK_LIFETIME_MS, type ContextEntry, type ReadUnitGrant } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { writeFileSync } from "node:fs";
import { handleAgentApi } from "../src/messaging/agent-api.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { ensureAgentKey } from "../src/messaging/agent-key.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { RelayClient } from "../src/relay/relay.ts";

const live = () => true;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function setup(t: TestContext) {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "ac-context-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const db = openDb(join(dir, "test.db"));
  t.after(() => {
    db.close();
    const target = realpathSync.native(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith("ac-context-"));
    rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  });
  const p = new Projects(db).register(workspace);
  assert.ok(p.ok);
  const enrollment = randomUUID(),
    audience = randomUUID(),
    profile = sha("generated deliver profile");
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: p.root });
  const curation = new OwnerCuration(db, owner);
  const now = Date.now();
  const store = new ClaudeTaskReads(db, undefined, () => now);
  store.configure(enrollment, { name: "Generated evidence", audience, includeNew: false }, null);
  store.setTrust(profile, null);
  const collection = () => store.view(enrollment).collection!.id;
  /** A record in the collection, or (shared: false) one the unit can't see. */
  const submit = (body: string, shared = true) => {
    const id = randomUUID();
    curation.change({ action: "submit", enrollment, id, item: id, predecessor: null, body });
    if (shared) store.classify(enrollment, collection(), [id], true);
    return id;
  };
  const authorize = (context: ReadUnitGrant["context"] | null = { query: "generated rollout checklist", budget: 2048 }) => {
    const view = store.view(enrollment);
    const g: ReadUnitGrant = {
      unit: randomUUID(),
      enrollment,
      audience,
      profile,
      epoch: view.epoch!,
      collection: collection(),
      launchedAt: now,
      expiresAt: now + TASK_LIFETIME_MS,
      operations: context ? ["context", "search", "read"] : ["search", "read"],
      ...(context && { context }),
    };
    store.grant(g);
    return g;
  };
  const debits = (unit: string) => (db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit) as { n: number }).n;
  return { db, store, submit, authorize, debits, enrollment, collection };
}

test("selection terms: lower-cased words of three or more characters, without common words, each once", () => {
  assert.deepEqual(contextTerms("The rollout CHECKLIST for the rollout: v2 of it"), ["rollout", "checklist"]);
  assert.deepEqual(contextTerms("Überprüfung der Größe"), ["überprüfung", "der", "größe"]);
});

test("the packet ranks visible records by distinct terms matched, then newest first, within the budget", (t) => {
  const f = setup(t);
  const older = f.submit("Generated rollout checklist, older copy.");
  const one = f.submit("Only the rollout is mentioned here.");
  const newer = f.submit("Generated rollout checklist, newer copy.");
  f.submit("Generated rollout checklist kept private.", false);
  f.submit("Nothing relevant at all.");
  const g = f.authorize();
  const packet = f.store.context(g, randomUUID(), live)!;
  assert.deepEqual(
    packet.entries.map((e) => e.revision),
    [newer, older, one],
  );
  assert.ok(Buffer.byteLength(toolResultText(packet), "utf8") <= 2048);
  // The handles are the exact ones the read tool accepts: no invented handles needed to follow up.
  const entry = packet.entries[0] as ContextEntry;
  assert.equal(f.store.read(g, entry.revision, entry.digest, randomUUID(), live)?.source.quote, entry.quote);
});

test("the whole serialized packet stays within its budget; a quote that doesn't fit is cut and marked", (t) => {
  const f = setup(t);
  f.submit(`Generated rollout checklist: ${"a step with “quotes” and \\ escapes. ".repeat(40)}`);
  f.submit(`Generated rollout checklist two: ${"b ".repeat(400)}`);
  const g = f.authorize({ query: "generated rollout checklist", budget: 512 });
  const packet = f.store.context(g, randomUUID(), live)!;
  // The budget covers the exact MCP text the relay gives the model, indentation and escaping included.
  assert.ok(Buffer.byteLength(toolResultText(packet), "utf8") <= 512);
  assert.equal(f.store.contextRecords(g.unit).slot?.bytes, Buffer.byteLength(toolResultText(packet), "utf8"));
  assert.equal(packet.entries.length, 1);
  assert.equal(packet.entries[0].truncated, true);
  assert.ok(packet.entries[0].quote.length >= 80);
});

test("one packet per unit: the same request replays without a second debit; another request gets nothing", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const g = f.authorize();
  const first = randomUUID();
  const packet = f.store.context(g, first, live);
  assert.ok(packet?.entries.length);
  assert.equal(f.debits(g.unit), 1);
  assert.deepEqual(f.store.context(g, first, live), packet);
  assert.equal(f.debits(g.unit), 1, "a replay takes no second debit");
  // The store is synchronous, so calls in one engine never interleave: a second key always meets the committed slot.
  assert.equal(f.store.context(g, randomUUID(), live), null);
  assert.equal(f.debits(g.unit), 1);
  const records = f.store.contextRecords(g.unit);
  assert.equal(records.slot?.request, first);
  assert.deepEqual(
    records.attempts.map((r) => [r.request === first, r.attempt, r.outcome]),
    [
      [true, 1, "released"],
      [true, 2, "released"],
      [false, 1, "refused"],
    ],
  );
});

test("an empty packet is the unit's one packet, recorded as empty and distinct from a refusal", (t) => {
  const f = setup(t);
  f.submit("Nothing that matches.");
  const g = f.authorize({ query: "generated rollout checklist", budget: 1024 });
  assert.deepEqual(f.store.context(g, randomUUID(), live), { authorizedEnrollment: f.enrollment, entries: [] });
  assert.equal(f.store.context(g, randomUUID(), live), null);
  assert.deepEqual(
    f.store.contextRecords(g.unit).attempts.map((r) => r.outcome),
    ["released-empty", "refused"],
  );
  assert.equal(f.store.contextRecords(g.unit).slot?.items, 0);
});

test("a change between assembly and release refuses the attempt and commits neither slot nor debit", (t) => {
  const f = setup(t);
  const selected = f.submit("Generated rollout checklist.");
  const better = f.submit("Generated rollout checklist with every rollout term: generated, rollout, checklist.", false);
  const changes: Record<string, (db: typeof f.db) => void> = {
    // The selected revision stops being visible.
    deleted: (db) => db.prepare("DELETE FROM knowledge_read_items WHERE item=?").run(selected),
    // A better-matching record becomes visible, changing the ranking.
    reranked: (db) => db.prepare("INSERT INTO knowledge_read_items(enrollment,item) VALUES(?,?)").run(f.enrollment, better),
    // The unit is revoked.
    revoked: (db) => db.prepare("UPDATE knowledge_read_units SET revoked=1").run(),
  };
  for (const [name, change] of Object.entries(changes)) {
    const g = f.authorize();
    let calls = 0;
    // The first check runs before assembly; the second inside the meter's transaction, just before release.
    const current = () => {
      if (++calls === 2) change(f.db);
      return true;
    };
    assert.equal(f.store.context(g, randomUUID(), current), null, name);
    assert.equal(f.debits(g.unit), 0, name);
    assert.equal(f.store.contextRecords(g.unit).slot, undefined, name);
  }
  // Losing currency at release refuses too.
  const g = f.authorize();
  let calls = 0;
  assert.equal(
    f.store.context(g, randomUUID(), () => ++calls === 1),
    null,
  );
  assert.equal(f.store.contextRecords(g.unit).slot, undefined);
});

test("after a lost response: a same-key retry after withdrawal gets nothing, and delivery stays unknown", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const g = f.authorize();
  const key = randomUUID();
  const packet = f.store.context(g, key, live)!;
  // The connection closed before the response was written.
  f.store.contextTransport(
    g.unit,
    key,
    "unknown",
    packet.entries.map((e) => e.revision),
  );
  f.store.revoke(g.unit);
  assert.equal(f.store.context(g, key, live), null);
  const { slot } = f.store.contextRecords(g.unit);
  assert.equal(slot?.transport, "unknown");
  assert.equal(slot?.entries, null, "no transport receipt: delivered entries stay unset");
  // A new key, as a later call from the model would have, is refused as well.
  assert.equal(f.store.context(g, randomUUID(), live), null);
});

test("the relay's same-key retry after a lost response replays the packet without a second debit and records its receipt", (t) => {
  const f = setup(t);
  const id = f.submit("Generated rollout checklist.");
  const g = f.authorize();
  const key = randomUUID();
  const packet = f.store.context(g, key, live)!;
  f.store.contextTransport(g.unit, key, "unknown", [id]);
  assert.deepEqual(f.store.context(g, key, live), packet);
  assert.equal(f.debits(g.unit), 1);
  f.store.contextTransport(g.unit, key, "handed", [id]);
  const { slot } = f.store.contextRecords(g.unit);
  assert.equal(slot?.transport, "handed");
  assert.deepEqual(slot?.entries, [id]);
});

test("delivered entries are recorded only once the transport took the response, and only once", (t) => {
  const f = setup(t);
  const id = f.submit("Generated rollout checklist.");
  const g = f.authorize();
  const key = randomUUID();
  f.store.context(g, key, live);
  assert.equal(f.store.contextRecords(g.unit).slot?.transport, "pending");
  f.store.contextTransport(g.unit, key, "handed", [id]);
  f.store.contextTransport(g.unit, key, "unknown", []);
  const { slot } = f.store.contextRecords(g.unit);
  assert.equal(slot?.transport, "handed");
  assert.deepEqual(slot?.entries, [id]);
  assert.equal(slot?.position, null, "not observed at the tool boundary in a direct store call");
});

test("a context unit needs its fixed query and budget; other units can't call it", (t) => {
  const f = setup(t);
  for (const context of [
    { query: "", budget: 2048 },
    { query: "the and for", budget: 2048 },
    { query: "generated", budget: 100 },
    { query: "generated", budget: 5000 },
    { query: "generated", budget: 1.5 },
  ])
    assert.throws(() => f.authorize(context), JSON.stringify(context));
  // Context requested without the operation, or the operation without its context: refused at grant.
  const view = f.store.view(f.enrollment);
  const base = {
    enrollment: f.enrollment,
    audience: view.collection!.audience,
    profile: sha("generated deliver profile"),
    epoch: view.epoch!,
    collection: f.collection(),
    launchedAt: Date.now(),
    expiresAt: Date.now() + 1000,
  };
  assert.throws(() => f.store.grant({ ...base, unit: randomUUID(), operations: ["context"] }));
  assert.throws(() => f.store.grant({ ...base, unit: randomUUID(), operations: ["read"], context: { query: "generated", budget: 2048 } }));
  const reader = f.authorize(null);
  assert.equal(f.store.context(reader, randomUUID(), live), null);
  // The tool takes no arguments: the agent can't steer the selection.
  assert.equal(memoryContext.accepts({}), true);
  assert.equal(memoryContext.accepts({ query: "anything" }), false);
});

test("the agent API reports a tool's response as handed once written, and as unknown when the connection closed first", async (t) => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-context-http-"));
  const db = openDb(":memory:");
  const outcomes: string[] = [];
  const keys: string[] = [];
  let hold: Promise<void> = Promise.resolve();
  let entered = () => {};
  const tools = new AgentTools().register({
    name: "probe",
    description: "test",
    requiredTrust: "routing",
    inputSchema: { type: "object" },
    async run(call) {
      keys.push(call.idempotencyKey);
      call.afterResponse?.((outcome) => outcomes.push(outcome));
      entered();
      await hold;
      return { ok: true };
    },
  });
  const integrations = new Integrations().register({
    id: "gamma",
    tools: ["probe"],
    identity: {
      resolve: async (ctx) => ({
        ok: true,
        principal: {
          kind: "agent-session",
          agent: "gamma",
          sessionId: ctx.envSessionId!,
          workspace: null,
          evidence: [{ kind: "client-asserted", source: "test" }],
          trust: "routing",
        },
      }),
      stillMatches: (p, _a, ctx) => ctx.envSessionId === p.sessionId,
      grantContextKey: () => "gamma",
    },
    sessions: { eligibility: (id) => ({ ok: true, session: { agent: "gamma", sessionId: id, title: null, workspace: null } }) },
  });
  const key = ensureAgentKey(dir);
  const readBody = (req: IncomingMessage) =>
    new Promise<Record<string, unknown>>((resolve) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => resolve(body ? JSON.parse(body) : {}));
    });
  const json = (r: ServerResponse, status: number, body: unknown) => {
    if (!r.destroyed) r.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const deps = {
    integrations,
    grants: new Grants(),
    access: new AgentAccess(db),
    bindLimiter: new BindLimiter(),
    projects: new Projects(db),
    tools,
    messenger: new Messenger(db, integrations, { projects: new Projects(db), access: new AgentAccess(db) }),
    agentKey: () => key,
    readBody,
    json,
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (!(await handleAgentApi(req, res, new URL(req.url ?? "/", "http://x").pathname, req.method ?? "GET", deps))) json(res, 404, {});
  });
  t.after(() => {
    server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(join(dir, "server.json"), JSON.stringify({ port: (server.address() as { port: number }).port, pid: process.pid }));
  const relay = new RelayClient({ client: "gamma", sessionEnv: "GAMMA_SESSION" }, { AGENT_CONNECTOR_DATA: dir, GAMMA_SESSION: "s1" });
  const first = await relay.call("probe", {}, undefined);
  assert.equal(first.ok, true, JSON.stringify(first.result));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(outcomes, ["handed"]);
  // The connection drops while the tool is still running, before any response headers: no receipt, so that response's
  // outcome is unknown. The relay then retries the same request once, under the same idempotency key, and that response
  // is handed. (A loss after headers, while the body is read, is a different path in the relay and isn't covered here.)
  let release = () => {};
  hold = new Promise<void>((r) => (release = r));
  const inside = new Promise<void>((r) => (entered = r));
  const lost = relay.call("probe", {}, undefined).catch(() => "lost");
  await inside;
  server.closeAllConnections();
  release();
  await lost;
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(outcomes, ["handed", "unknown", "handed"]);
  assert.equal(keys.length, 3);
  assert.notEqual(keys[0], keys[1]);
  assert.equal(keys[1], keys[2], "the relay's retry after a lost connection keeps the request's key");
});

test("a candidate too long to fit is skipped, and packing continues with the next one that fits", (t) => {
  const f = setup(t);
  const short = f.submit("Generated rollout checklist: short.");
  f.submit(`Generated rollout checklist, long: ${"x".repeat(3000)}`);
  // The size of a packet holding only the short record, measured as the model would receive it.
  const alone = f.store.context(f.authorize({ query: "short", budget: 4096 }), randomUUID(), live)!;
  const shortSize = Buffer.byteLength(toolResultText(alone), "utf8");
  // Ten bytes more: the newer long record ranks first, but far less than the minimum quote of it fits, so it is
  // skipped and the short one, behind it, is packed whole.
  const g = f.authorize({ query: "generated rollout checklist", budget: shortSize + 10 });
  const packet = f.store.context(g, randomUUID(), live)!;
  assert.deepEqual(
    packet.entries.map((e) => [e.revision, e.truncated]),
    [[short, false]],
  );
  assert.ok(Buffer.byteLength(toolResultText(packet), "utf8") <= shortSize + 10);
  // With room, the long record comes first, cut to fit the budget.
  const roomy = f.store.context(f.authorize({ query: "generated rollout checklist", budget: 1024 }), randomUUID(), live)!;
  assert.equal(roomy.entries[0].truncated, true);
  assert.ok(Buffer.byteLength(toolResultText(roomy), "utf8") <= 1024);
});

test("attempts under one key keep every outcome: refusal then release, and release then refusal after withdrawal", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const g = f.authorize();
  const key = randomUUID();
  assert.equal(
    f.store.context(g, key, () => false),
    null,
  );
  assert.ok(f.store.context(g, key, live));
  f.store.revoke(g.unit);
  assert.equal(f.store.context(g, key, live), null);
  assert.deepEqual(
    f.store.contextRecords(g.unit).attempts.map((a) => [a.attempt, a.outcome]),
    [
      [1, "refused"],
      [2, "released"],
      [3, "refused"],
    ],
  );
  assert.equal(f.debits(g.unit), 1, "one debit across all attempts");
});

test("an offered tool the agent never called reads differently from one never offered; positions come from the boundary", (t) => {
  const f = setup(t);
  f.submit("Generated rollout checklist.");
  const omitted = f.authorize();
  assert.deepEqual(f.store.contextRecords(omitted.unit), { offered: true, slot: undefined, attempts: [] });
  const reader = f.authorize(null);
  assert.deepEqual(f.store.contextRecords(reader.unit), { offered: false, slot: undefined, attempts: [] });
  const g = f.authorize();
  f.store.context({ ...g, position: 2 }, randomUUID(), live);
  const records = f.store.contextRecords(g.unit);
  assert.equal(records.slot?.position, 2, "two other tool calls came first");
  assert.equal(records.attempts[0].position, 2);
});
