import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { type ExecutionCapability, type ExecutionOptions, ExecutionProfile, type ExecutionProfileDescriptor, profileQuery } from "../src/execution-profile.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { Registry } from "../src/registry/registry.ts";

const descriptor: ExecutionProfileDescriptor = {
  id: "example-local",
  provider: "example",
  executionEnvironment: "trusted-local",
  harness: "example-client",
  harnessVersion: "3",
  build: "fixture-pin",
  installation: "private-installation",
  installationIdentity: "private-machine",
  configuration: "private-configuration",
  destination: "scripted response",
  disclosure: "This program runs under your Windows account.",
};
const owner = { kind: "user" } as const;
const core = ["create", "message", "cancel", "cleanup"] as const;
const off = { collaboration: false, gracefulRecovery: false, crashRecovery: false };
const accept = (profile: ExecutionProfile, options: Partial<ExecutionOptions> = {}) => ({
  revision: profile.view(true).revision,
  accept: true,
  options: { ...off, ...options },
});

function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const clock = { now: Date.UTC(2026, 0, 1) };
  const registry = new Registry(db, { now: () => clock.now });
  const audit = new AuditLog(db);
  const make = (d = descriptor) => new ExecutionProfile(d, registry, audit);
  const profile = make();
  const observe = (operation: ExecutionCapability, value = true, id = "fixture", validUntil?: number) =>
    registry.observe({ ...profileQuery(descriptor, operation), value, source: { kind: "qualification", id }, validUntil });
  for (const key of core) observe(key);
  return { db, clock, registry, audit, make, profile, observe };
}

test("qualified operations require desktop consent for this engine, profile and installation", (t) => {
  const { profile, make, audit, registry } = fixture(t);
  const paired = profile.view(false);
  assert.deepEqual([paired.revision, paired.installation, paired.configuration, paired.build], [null, null, null, null]);
  assert.equal(paired.editable, false);
  assert.equal(paired.consented, false);
  assert.equal(paired.disclosure, descriptor.disclosure);
  assert.deepEqual(paired.capabilities.message, { qualification: "confirmed", enabled: false });
  const before = profile.lease();
  const decision = accept(profile);
  assert.equal(profile.change(owner, decision), undefined);
  assert.equal(before(), false);
  assert.equal(profile.allows("message"), true);
  assert.equal(profile.view(true).installation, descriptor.installation);
  assert.equal(profile.view(true).build, descriptor.build);
  assert.equal(profile.view(true).editable, true);
  const restart = make();
  assert.equal(restart.view(true).consented, false);
  assert.equal(restart.allows("create"), false);
  assert.match(restart.change(owner, accept(profile))!, /changed/);
  for (const [key, text] of Object.entries(descriptor)) {
    const other = make({ ...descriptor, [key]: text + "-other" });
    assert.equal(other.view(true).capabilities.create.qualification, "unknown", key);
    assert.equal(other.allows("create"), false);
    assert.match(other.change(owner, decision)!, /changed/);
    assert.match(other.change(owner, accept(other))!, /qualified/);
  }
  const report = JSON.stringify([registry.list({}), audit.recent()]);
  for (const value of [descriptor.installation, descriptor.configuration, descriptor.disclosure, decision.revision!]) assert.ok(!report.includes(value));
  assert.equal(audit.recent().filter((e) => e.outcome === "accepted").length, 1);
});

test("runtime changes to a caller's descriptor or response object cannot rebind a decision", (t) => {
  const { make, observe } = fixture(t);
  observe("collaboration");
  const runtime = { ...descriptor };
  const profile = make(runtime);
  runtime.provider = "another";
  const decision = accept(profile);
  assert.equal(profile.change(owner, decision), undefined);
  decision.options.collaboration = true;
  const view = profile.view(true);
  assert.equal(view.provider, descriptor.provider);
  view.capabilities.collaboration.enabled = true;
  assert.equal(profile.view(true).capabilities.collaboration.enabled, false);
  assert.throws(() => make({ ...descriptor, disclosure: " " }), /Incomplete/);
});

test("stale, non-owner and malformed decisions cannot add capabilities or change the revision", (t) => {
  const { profile } = fixture(t);
  const edit = accept(profile);
  assert.match(profile.change({ kind: "system", component: "engine" }, edit)!, /owner/);
  assert.match(profile.change({ kind: "unidentified", reason: "paired browser" }, edit)!, /owner/);
  for (const input of [
    null,
    [],
    Object.create(edit),
    { ...edit, revision: null },
    { ...edit, accept: "true" },
    { ...edit, accept: false },
    { ...edit, provider: "other" },
    { ...edit, options: { ...off, crashRecovery: 1 } },
    { ...edit, options: { ...off, billing: true } },
    { ...edit, options: { collaboration: true } },
    { ...edit, options: Object.create(off) },
  ])
    assert.match(profile.change(owner, input)!, /Invalid/);
  assert.equal(profile.view(true).revision, edit.revision);
  assert.equal(profile.allows("create"), false);
  assert.equal(profile.change(owner, edit), undefined);
  assert.match(profile.change(owner, { revision: edit.revision, accept: false })!, /changed/);
  assert.equal(profile.allows("create"), true);
});

test("collaboration and the two forms of recovery need independent qualification and selection, billing always stays separate", (t) => {
  const { profile, observe } = fixture(t);
  assert.equal(profile.change(owner, accept(profile)), undefined);
  observe("billing");
  assert.deepEqual(profile.view(true).capabilities.billing, { qualification: "confirmed", enabled: false });
  assert.equal(profile.allows("billing"), false);
  for (const key of ["collaboration", "gracefulRecovery", "crashRecovery"] as const) {
    const old = profile.lease();
    const change = accept(profile, { [key]: true });
    assert.match(profile.change(owner, change)!, /selected capability/);
    assert.equal(old(), true);
    observe(key);
    assert.equal(profile.allows(key), false);
    assert.equal(profile.change(owner, change), undefined);
    assert.equal(old(), false);
    assert.equal(profile.allows(key), true);
    for (const k of ["collaboration", "gracefulRecovery", "crashRecovery"] as const) assert.equal(profile.view(true).capabilities[k].enabled, key === k);
    observe(key, false);
    assert.equal(profile.allows(key), false);
    assert.equal(profile.allows("message"), true);
  }
});

test("core loss blocks actions and permanently expires an affected lease, withdrawal survives evidence and audit failures", (t) => {
  const { profile, observe, db, clock } = fixture(t);
  assert.equal(profile.change(owner, accept(profile)), undefined);
  for (const key of core) {
    const held = profile.lease();
    assert.equal(held(), true);
    observe(key, false, "second");
    assert.equal(profile.view(true).capabilities[key].qualification, "disputed");
    assert.equal(profile.view(true).capabilities.message.enabled, false);
    assert.equal(held(), false);
    observe(key, true, "second");
    assert.equal(held(), false);
  }
  const latest = profile.lease();
  const expires = clock.now + 1;
  observe("create", true, "fixture", expires);
  observe("create", true, "second", expires);
  clock.now = expires;
  assert.equal(latest(), false);
  assert.equal(profile.view(true).capabilities.create.qualification, "unknown");
  const withdraw = () => profile.change(owner, { revision: profile.view(true).revision, accept: false });
  assert.equal(withdraw(), undefined);
  observe("create");
  assert.equal(profile.change(owner, accept(profile)), undefined);
  const live = profile.lease();
  db.exec("CREATE TRIGGER missing_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT,'audit failure'); END");
  assert.match(withdraw()!, /audit unavailable/);
  assert.equal(profile.view(true).consented, false);
  assert.equal(live(), false);
  assert.match(profile.change(owner, accept(profile))!, /audit unavailable/);
  assert.equal(profile.allows("message"), false);
});

test("revocation and immediate acceptance keep old work invalid, Registry failures close access", (t) => {
  const { profile, db } = fixture(t);
  assert.equal(profile.change(owner, accept(profile)), undefined);
  const old = profile.lease();
  const revision = profile.view(true).revision;
  assert.equal(profile.change(owner, { revision, accept: false }), undefined);
  assert.equal(profile.change(owner, accept(profile)), undefined);
  assert.equal(old(), false);
  const fresh = profile.lease();
  assert.equal(fresh(), true);
  db.exec("DROP TABLE registry_observation");
  assert.equal(fresh(), false);
  assert.equal(profile.view(true).capabilities.create.qualification, "unknown");
  assert.equal(profile.change(owner, { revision: profile.view(true).revision, accept: false }), undefined);
});
