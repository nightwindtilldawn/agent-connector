// Run from a checkout containing the registry. No dependency on an unmerged
// branch in CI, no writes to that checkout and no production registrations.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const moduleAt = (path) => import(pathToFileURL(resolve(path)).href);
const { Registry } = await moduleAt("src/registry/registry.ts");
const { openDb } = await moduleAt("src/db.ts");
const { Billing } = await moduleAt("src/billing.ts");

// Synthetic subject convention for the experiment only. No change to the field table.
function query(profile, operation, config = "config-a", route = "route-a") {
  const tuple = JSON.stringify(["fixture-v1", route, profile, config, operation]);
  return {
    kind: "route-capability",
    subject: createHash("sha256").update(tuple).digest("hex"),
    scope: { harness: "fixture", harnessVersion: "1" },
  };
}
const profiles = ["trusted-local", "api", "isolated"];
const ops = ["create", "message", "cancel", "graceful", "crash", "collaborate", "billing"];

for (const profile of profiles) {
  test(profile + " evidence stays scoped and grants no dispatch", async (t) => {
    const db = openDb(":memory:");
    t.after(() => db.close());
    let now = Date.UTC(2026, 0, 1);
    const registry = new Registry(db, { now: () => now });
    const verify = (q, dimension = "qualification") => registry.verify({ ...q, dimension });
    const source = { kind: "qualification", id: "synthetic-run" };
    const q = query(profile, "create");
    const fact = { ...q, field: "qualification" };
    registry.observe({ ...fact, value: true, source, validUntil: now + 1000 });
    for (const p of profiles) {
      for (const op of ops) {
        assert.equal(verify(query(p, op)), p === profile && op === "create" ? "confirmed" : "unknown");
      }
    }
    assert.equal(verify(query(profile, "create", "config-b")), "unknown");
    assert.equal(verify(query(profile, "create", "config-a", "route-b")), "unknown");
    assert.equal(verify({ ...q, scope: { ...q.scope, harnessVersion: "2" } }), "unknown");
    assert.equal(verify(q, "compatibility"), "unknown");
    assert.throws(() => verify({ ...q, scope: { ...q.scope, route: "route-a" } }), /scope/);
    assert.throws(() => registry.pin(fact, true));
    const entitlement = { kind: "route", subject: "route-a", scope: { account: "fixture-a" } };
    registry.observe({ ...entitlement, field: "entitlement", value: true, source: { kind: "reader", id: "fixture" } });
    assert.equal(verify(entitlement, "entitlement"), "confirmed");
    assert.equal(verify({ ...entitlement, scope: { account: "fixture-b" } }, "entitlement"), "unknown");
    registry.observe({ ...q, field: "compatibility", value: true, source });
    registry.promote("fixture");
    assert.equal(verify(q, "compatibility"), "confirmed");
    const ref = registry.reference([fact]);
    let calls = 0;
    const agent = {
      id: "fixture",
      replies: {
        send() {
          calls++;
          return { id: "unexpected" };
        },
      },
    };
    const result = await new Billing(db).guard(agent).replies.send("synthetic", "fixture");
    assert.ok("error" in result);
    assert.equal(calls, 0);
    now += 1000;
    assert.equal(verify(q), "unknown");
    assert.equal(registry.readReference(ref.id).items[0].resolved.value, true);
    registry.observe({ ...fact, value: false, source });
    assert.equal(verify(q), "denied");
    registry.observe({ ...fact, value: true, source: { ...source, id: "other" } });
    assert.equal(verify(q), "disputed");
  });
}
