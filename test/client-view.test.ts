import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { clientView } from "../src/registry/client-view.ts";
import { registryView } from "../src/registry/view.ts";
import { nextRecheck } from "../web/src/registry-view.ts";
import { sample } from "./fixtures/sample-client.ts";

test("Settings keeps installation, version and operation evidence separate through replacement and withdrawal", async (t) => {
  const f = sample(t);
  const read = () => clientView(f.registry);
  assert.deepEqual(read(), { installations: [], checks: [] });
  await f.scan(f.machine.sha);
  const first = read();
  assert.equal(first.installations.length, 2);
  assert.equal(first.checks.length, 3);
  assert.ok(first.checks.every((c) => c.state === "passed"));
  assert.equal(first.installations.find((i) => i.harness.endsWith("/version"))?.version, "1.2.3");
  assert.equal(first.installations.find((i) => i.harness.endsWith("/image"))?.version, "unreported");
  assert.ok(!JSON.stringify(first).includes("mock"));
  assert.deepEqual(read(), first);
  const expiry = Math.min(...first.checks.map((c) => c.expires!));
  assert.equal(nextRecheck(registryView(f.registry, []), 0), expiry);
  assert.ok(clientView(f.registry, expiry).checks.some((c) => c.state === "expired"));
  f.machine.sha = "a".repeat(64);
  f.machine.id = "replacement";
  f.machine.stage = false;
  await f.scan();
  const after = read();
  assert.ok(after.checks.some((c) => c.operation === "stage-integrity" && c.state === "failed"));
  assert.ok(after.checks.some((c) => c.operation === "image-x64" && c.state === "passed"));
  assert.ok(after.installations.every((i) => i.state !== "unknown"));
  assert.equal(after.installations.find((i) => i.harness.endsWith("/image"))?.build, f.machine.sha);
  assert.equal(after.checks.filter((c) => c.operation === "isolated-version").length, 1);
  f.adapter.locate = async () => undefined;
  await assert.rejects(f.scan());
  const retired = read().installations.find((i) => i.harness.endsWith("/image"));
  assert.equal(retired?.state, "retired");
  assert.equal(retired?.build, undefined);
  assert.equal(f.counts.runs, 1);
});
test("display preserves isolated release identifiers without parsing or joining them", (t) => {
  const { registry } = sample(t);
  const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const at = Date.now();
  const names = ["1.2.3-preview.2.4", "1.2.3+aa44bb77"];
  for (const value of [...names, "1.2.3\\private"]) {
    const scope = { harness: "example/version", harnessVersion: value };
    const subject = digest(value);
    registry.observe({
      kind: "route-capability",
      subject,
      field: "qualification",
      scope,
      value: true,
      source: { kind: "qualification", id: "isolated/isolated-version/1", locator: "isolated/" + digest("contract") },
      fetchedAt: at,
      validUntil: at + 7 * 86400000,
      evidence: digest(subject, "isolated-version", at, true),
    });
    registry.observe({
      kind: "installation",
      subject,
      field: "installation",
      scope: { harness: scope.harness },
      value: JSON.stringify({ version: value, build: subject, fingerprint: digest("file", value) }),
      source: { kind: "reader", id: "installation/1" },
    });
  }
  const report = clientView(registry);
  assert.deepEqual(report.checks.map((c) => c.version).sort(), [...names].sort());
  assert.deepEqual(report.installations.flatMap((i) => (i.version ? [i.version] : [])).sort(), [...names].sort());
  assert.ok(!JSON.stringify(report).includes("private"));
});

test("out-of-scope observations and conflicting producers never supply a new pass", async (t) => {
  const f = sample(t);
  await f.scan();
  const q = f.registry.list({ kind: "route-capability" })[0];
  const row = f.registry.history(q)[0];
  f.registry.observe({ kind: q.kind, field: q.field, subject: q.subject, scope: q.scope, source: { kind: "qualification", id: "other" }, value: false });
  const report = clientView(f.registry);
  assert.ok(!report.checks.some((c) => c.subject === q.subject && c.state === "passed"));
  assert.ok(!JSON.stringify(report).includes(row.source.locator!));
});
