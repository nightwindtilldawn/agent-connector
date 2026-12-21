import assert from "node:assert/strict";
import { test } from "node:test";
import { Billing, type BillingProof } from "../src/billing.ts";
import type { SessionView } from "../src/api-types.ts";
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
  const d = localDescriptor(import.meta.filename, "old-machine");
  for (const op of coreCapabilities) registry.observe({ ...profileQuery(d, op), value: true, source: { kind: "qualification", id: "old" } });
  const { isolated, local } = await grokLaunchers(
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

test("the installation diagnostic needs a fresh decision, publishes only after release and never grants access", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const descriptor = localDescriptor("same-file", "host-A");
  const audit = new AuditLog(db);
  let releases = 0,
    fail = true;
  const profile = new ExecutionProfile(descriptor, registry, audit, (authorized) => ({
    ready: Promise.resolve(),
    key: () => undefined,
    ended: () => false,
    async stop() {
      assert.ok(authorized());
      if (fail) throw Error("unconfirmed");
    },
    release() {
      assert.equal(registry.history(profileQuery(descriptor, "create")).length, 0);
      releases++;
    },
  }));
  const launcher = new SessionLauncher(
    LOCAL_LAUNCH,
    () => {
      throw Error("unexpected start");
    },
    undefined,
    undefined,
    { profile },
  );
  const check = () => ({ revision: profile.view(true).revision, check: true });
  const first = check();
  assert.ok(!profile.view(false).canCheck);
  await assert.rejects(launcher.decide({ ...first, accept: true }), /Review/);
  await assert.rejects(launcher.decide(first), /unconfirmed/);
  assert.ok(launcher.view().session);
  fail = false;
  await launcher.close();
  assert.ok(profile.view(true).canCheck);
  await assert.rejects(launcher.decide(first), /Review/);
  await launcher.decide(check());
  assert.equal(releases, 2);
  assert.equal(launcher.view().session, null);
  assert.ok(!profile.view(true).consented && !profile.view(true).canCheck);
  for (const op of coreCapabilities) {
    assert.equal(profile.view(true).capabilities[op].qualification, "confirmed");
    assert.ok(!profile.allows(op));
    assert.equal(registry.history(profileQuery({ ...descriptor, installationIdentity: "host-B" }, op)).length, 0);
  }
  await assert.rejects(launcher.open(process.cwd(), profile.view(true).revision!), /Review/);
});

test("closing a pending check never qualifies it, even if its result arrives late", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pending = Promise.withResolvers<void>();
  const profile = new ExecutionProfile(localDescriptor("same-file", "host-A"), new Registry(db), new AuditLog(db), () => ({
    ready: pending.promise,
    key: () => undefined,
    ended: () => false,
    async stop() {},
    release() {},
  }));
  const launcher = new SessionLauncher(
    LOCAL_LAUNCH,
    () => {
      throw Error("unexpected start");
    },
    undefined,
    undefined,
    { profile },
  );
  const check = launcher.decide({ revision: profile.view(true).revision, check: true });
  await launcher.close();
  pending.resolve();
  await assert.rejects(check, /cancelled/);
  assert.ok(profile.view(true).canCheck);
  assert.equal(profile.view(true).capabilities.create.qualification, "unknown");
});

test("revocation invalidates pending startup before cleanup and keeps the slot until stop succeeds", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const descriptor = localDescriptor("test", "fixture");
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

test("a late startup rejection after reopen cannot release the replacement's slot", async () => {
  const slot = new LaunchSlot();
  const pending = Promise.withResolvers<void>();
  let starts = 0,
    releases = 0;
  const start = () => {
    const id = ++starts;
    return {
      ready: id === 1 ? pending.promise : Promise.resolve(),
      stop: async () => {},
      release() {
        releases++;
      },
      key: () => "test:" + id,
      ended: () => false,
    };
  };
  const make = (id: string) => new SessionLauncher({ id, name: id, help: "" }, start, undefined, undefined, { slot });
  const first = make("first"),
    second = make("second");
  const stale = first.open(process.cwd());
  await first.close();
  assert.equal(await first.open(process.cwd()), "test:2");
  pending.reject(Error("late failure"));
  await assert.rejects(stale, /late failure/);
  assert.equal(releases, 1);
  await assert.rejects(second.open(process.cwd()), /other execution profile/);
  await first.close();
  assert.equal(await second.open(process.cwd()), "test:3");
  await second.close();
});

test("billing withdrawal preserves Stop on a running offline session and blocks the next send", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const billing = new Billing(db);
  const adapter = {
    id: "fixture",
    billing: { localOnly: true as const, verify: () => ({ source: "local" as const, remoteFallback: false as const }) },
    workbench: { footer: () => ({ kind: "composer" as const }) },
    replies: { send: () => ({ id: "ok" }), status: () => undefined },
  };
  const guarded = billing.guard(adapter);
  const rule = { mode: "strict", monthlyCents: 0, taskCents: 0, sources: [], stopPercent: 80 };
  const edit = (value: object | null) =>
    billing.change({ kind: "user" }, { provider: adapter.id, revision: billing.view([adapter]).revision, rule: value }, [adapter]);
  const footer = (state: string) => guarded.workbench!.footer!({ state, reachable: true } as SessionView)?.kind;
  assert.equal(edit(rule), undefined);
  assert.equal(footer("idle"), "composer");
  assert.equal(edit(null), undefined);
  assert.equal(footer("running"), "composer");
  assert.ok("error" in (await guarded.replies!.send("id", "test")));
  assert.equal(footer("idle"), "readonly");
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
