import assert from "node:assert/strict";
import { test } from "node:test";
import { Billing, type BillingProof } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { ExecutionProfile, profileQuery } from "../src/execution-profile.ts";
import { coreCapabilities } from "../src/execution-profile-types.ts";
import { grokLaunchers, LOCAL_LAUNCH, localDescriptor } from "../src/grok-profiles.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Registry } from "../src/registry/registry.ts";
import { Requests } from "../src/requests.ts";
import { LaunchSlot, SessionLauncher } from "../src/session-launcher.ts";

test("a missing pin cannot inherit another installation's evidence or consent", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const d = localDescriptor(import.meta.filename);
  for (const op of coreCapabilities) registry.observe({ ...profileQuery(d, op), value: true, source: { kind: "qualification", id: "old" } });
  const [isolated, local] = await grokLaunchers(
    {
      db,
      dataDir: process.cwd(),
      executable: d.installation,
      integrations: new Integrations(),
      requests: new Requests(),
      changed() {},
    },
    registry,
  );
  assert.equal(isolated.profile, undefined);
  assert.equal(local.view(true).profile!.capabilities.create.qualification, "unknown");
  assert.match(local.view(true).profile!.disclosure, /outside this folder without asking/);
  await assert.rejects(local.open(process.cwd()), /Review/);
});

test("revocation invalidates pending startup before cleanup and keeps the slot until stop succeeds", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const descriptor = localDescriptor("test");
  for (const op of coreCapabilities) registry.observe({ ...profileQuery(descriptor, op), value: true, source: { kind: "qualification", id: "test" } });
  const profile = new ExecutionProfile(descriptor, registry, new AuditLog(db));
  const slot = new LaunchSlot();
  const ready = Promise.withResolvers<void>();
  let allowed!: () => boolean;
  let fail = true;
  const start = () => ({
    ready: ready.promise,
    stop: async () => {
      if (fail) throw Error("Unconfirmed");
    },
    release() {},
    key: () => "test:session",
    ended: () => false,
  });
  const local = new SessionLauncher(
    LOCAL_LAUNCH,
    (_w, _l, _t, lease) => {
      allowed = lease;
      return start();
    },
    undefined,
    undefined,
    { slot, profile },
  );
  const other = new SessionLauncher({ id: "other", name: "Other", help: "" }, start, undefined, undefined, { slot });
  const revision = () => local.view(true).profile!.revision!;
  const approve = () => local.decide({ revision: revision(), accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
  await approve();
  const opening = local.open(process.cwd(), revision());
  assert.ok(allowed());
  const revoked = local.decide({ revision: revision(), accept: false });
  assert.equal(allowed(), false);
  await assert.rejects(revoked, /Unconfirmed/);
  await assert.rejects(other.open(process.cwd()), /other execution profile/);
  fail = false;
  await local.close();
  await approve();
  assert.equal(allowed(), false);
  ready.resolve();
  await assert.rejects(opening, /changed/);
  assert.equal(await other.open(process.cwd()), "test:session");
  await other.close();
});

test("local-only adapters cannot use a paid queue, subscription claim or any remotely funded proof", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const billing = new Billing(db);
  let proof: BillingProof = { source: "local", remoteFallback: false };
  let turns = 0;
  const adapter = {
    id: "offline",
    billing: { localOnly: true as const, verify: () => proof },
    replies: { send: () => ({ id: String(++turns) }), status: () => undefined },
  };
  assert.throws(() => billing.guard({ ...adapter, billing: { ...adapter.billing, providerManaged: true } }), /paid transport/);
  const guarded = billing.guard(adapter);
  const send = () => guarded.replies!.send("test", "text");
  assert.ok("error" in (await send()));
  const rule = { mode: "strict", monthlyCents: 0, taskCents: 0, sources: [], stopPercent: 80 };
  assert.equal(billing.change({ kind: "user" }, { provider: adapter.id, revision: billing.view([adapter]).revision, rule }, [adapter]), undefined);
  assert.ok("id" in (await send()));
  proof = { source: "subscription", paidFallback: false };
  assert.ok("error" in (await send()));
  proof = { source: "api", currency: "USD", enforcedMaximumCents: 1 };
  assert.ok("error" in (await send()));
  assert.equal(turns, 1);
  assert.equal(billing.view([adapter]).providers[0].charged, 0);
});
