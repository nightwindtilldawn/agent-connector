// The registry's summary of tool startups (src/registry/feed.ts, docs/mcp-readiness.md): one operational fact per
// harness, written by the readiness feed and by nothing else. In-memory ledger; no relay, no client.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { recordedToolStartup, TOOL_STARTUP_CONFIRM_MS, TOOL_STARTUP_RETRY_MS, toolStartupFeed } from "../src/registry/feed.ts";
import { FIELDS, isDimension, RegistryError, TOOL_STARTUP_MAX_AGE_MS } from "../src/registry/fields.ts";
import { Registry } from "../src/registry/registry.ts";
import { registryView } from "../src/registry/view.ts";

const T0 = Date.parse("2026-12-22T10:00:00Z");
function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const clock = { now: T0 };
  const registry = new Registry(db, { now: () => clock.now });
  return { db, clock, registry, feed: toolStartupFeed(registry, { now: () => clock.now }) };
}
const query = (harness: string) => ({ kind: "harness", subject: harness, field: "toolStartup", scope: { harness } });
const refused = (fn: () => unknown, pattern: RegExp) => assert.throws(fn, (e: unknown) => e instanceof RegistryError && pattern.test(e.message));

test("a steady startup adds one row and is only confirmed; a change adds a row; silence writes nothing", (t) => {
  const f = fixture(t);
  assert.deepEqual(recordedToolStartup(f.registry, "alpha"), { status: "unknown" });
  assert.equal(f.feed.note("alpha", "listed"), true);
  assert.deepEqual(recordedToolStartup(f.registry, "alpha"), { status: "resolved", phase: "listed", at: T0 });
  // Thirty-second heartbeats for three minutes: nothing is written at all.
  for (let i = 0; i < 5; i++) {
    f.clock.now += 30_000;
    assert.equal(f.feed.note("alpha", "listed"), false);
  }
  assert.equal(recordedToolStartup(f.registry, "alpha").at, T0);
  // Then one confirmation, in place.
  f.clock.now = T0 + TOOL_STARTUP_CONFIRM_MS;
  assert.equal(f.feed.note("alpha", "listed"), true);
  assert.equal(f.registry.history(query("alpha")).length, 1);
  assert.equal(recordedToolStartup(f.registry, "alpha").at, T0 + TOOL_STARTUP_CONFIRM_MS);
  // A different phase is a new observation, at once.
  f.clock.now += 1_000;
  assert.equal(f.feed.note("alpha", "initialized"), true);
  assert.equal(f.registry.history(query("alpha")).length, 2);
  assert.equal(recordedToolStartup(f.registry, "alpha").phase, "initialized");
  // No relay reporting is not a "no": nothing is written, and another harness is untouched throughout.
  assert.equal(f.feed.note("alpha", null), false);
  assert.equal(f.feed.note("alpha", "closed" as never), false);
  assert.equal(f.registry.history(query("alpha")).length, 2);
  assert.deepEqual(recordedToolStartup(f.registry, "beta"), { status: "unknown" });
});

test("a recorded startup goes stale by itself and then counts for nothing, also across a restart", (t) => {
  const f = fixture(t);
  f.feed.note("alpha", "listed");
  f.clock.now = T0 + TOOL_STARTUP_MAX_AGE_MS;
  assert.equal(recordedToolStartup(f.registry, "alpha").status, "resolved");
  f.clock.now += 1;
  assert.deepEqual(recordedToolStartup(f.registry, "alpha"), { status: "stale", lastPhase: "listed", at: T0 });
  assert.equal(f.registry.resolve(query("alpha")).value, undefined, "a stale operational fact has no value to use");
  // A new engine on the same ledger: the old row is still stale, and a fresh report is recorded afresh.
  const restarted = new Registry(f.db, { now: () => f.clock.now });
  assert.equal(recordedToolStartup(restarted, "alpha").status, "stale");
  assert.equal(toolStartupFeed(restarted, { now: () => f.clock.now }).note("alpha", "started"), true);
  assert.deepEqual(recordedToolStartup(restarted, "alpha"), { status: "resolved", phase: "started", at: f.clock.now });
});

test("only the readiness reader speaks to the field: no document, qualification, seed, owner pin or dimension check", (t) => {
  const f = fixture(t);
  const base = { ...query("alpha"), value: "listed" };
  for (const kind of ["documentation", "qualification", "catalogue", "seed", "provider-api"] as const)
    refused(() => f.registry.observe({ ...base, source: { kind, id: "x" } }), /may not speak/);
  refused(() => f.registry.pin(query("alpha"), "listed"), /can't be pinned/);
  refused(() => f.registry.observe({ ...base, scope: {}, source: { kind: "reader", id: "x" } }), /harness/);
  refused(() => f.registry.observe({ ...base, scope: { harness: "alpha", account: "a|b" }, source: { kind: "reader", id: "x" } }), /account/);
  refused(() => f.registry.observe({ ...base, value: true, source: { kind: "reader", id: "x" } }), /toolStartup/);
  // It is not a verification dimension, so nothing can "verify" a harness through it.
  assert.equal(isDimension("toolStartup"), false);
  refused(
    () => f.registry.verify({ kind: "harness", subject: "alpha", scope: { harness: "alpha" }, dimension: "toolStartup" as never }),
    /not a verification dimension/,
  );
  assert.deepEqual([FIELDS.toolStartup.class, FIELDS.toolStartup.value, FIELDS.toolStartup.maxAgeMs], ["operational", "string", TOOL_STARTUP_MAX_AGE_MS]);
});

test("a startup summary is not an installation, a qualification or an entitlement, and none of them is a startup", (t) => {
  const f = fixture(t);
  f.feed.note("alpha", "listed");
  // The summary answers nothing else about the harness.
  for (const dimension of ["availability", "compatibility", "qualification"] as const) {
    const scope = dimension === "availability" ? {} : { harness: "alpha", harnessVersion: "1" };
    assert.equal(f.registry.verify({ kind: "harness", subject: "alpha", scope, dimension }), "unknown");
  }
  assert.equal(f.registry.resolve({ kind: "installation", subject: "a".repeat(64), field: "installation", scope: { harness: "alpha" } }).status, "unknown");
  assert.deepEqual(registryView(f.registry, []).clients, { installations: [], checks: [] });
  // And the other way: an installation record and a qualification for the same harness say nothing about startups.
  f.registry.observe({
    kind: "installation",
    subject: "b".repeat(64),
    field: "installation",
    scope: { harness: "beta" },
    value: JSON.stringify({ build: "c".repeat(64), version: "1.0.0" }),
    source: { kind: "reader", id: "installation/1" },
  });
  f.registry.observe({
    kind: "harness",
    subject: "beta",
    field: "qualification",
    scope: { harness: "beta", harnessVersion: "1.0.0" },
    value: true,
    source: { kind: "qualification", id: "q" },
  });
  assert.deepEqual(recordedToolStartup(f.registry, "beta"), { status: "unknown" });
  // What is stored names a harness and a phase: nothing else.
  const rows = f.db
    .prepare("SELECT kind, subject, field, scope, account, value, source_id, locator, evidence FROM registry_observation WHERE field = 'toolStartup'")
    .all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      {
        kind: "harness",
        subject: "alpha",
        field: "toolStartup",
        scope: '{"harness":"alpha"}',
        account: null,
        value: '"listed"',
        source_id: "mcp-readiness/1",
        locator: null,
        evidence: null,
      },
    ],
  );
});

test("a row the feed did not write is shown as unknown: another reader, another word, a locator or evidence", (t) => {
  const others = [
    { value: "listed", source: { kind: "reader" as const, id: "someone-else/1" } },
    { value: "ready", source: { kind: "reader" as const, id: "mcp-readiness/1" } },
    { value: "listed", source: { kind: "reader" as const, id: "mcp-readiness/1", locator: "session-a" } },
    { value: "listed", source: { kind: "reader" as const, id: "mcp-readiness/1" }, evidence: "relay r1 of session-a" },
  ];
  for (const other of others) {
    const f = fixture(t);
    // The Registry's own rules accept it: only this file's contract does not.
    f.registry.observe({ ...query("alpha"), ...other });
    assert.deepEqual(recordedToolStartup(f.registry, "alpha"), { status: "unknown" }, JSON.stringify(other));
    f.clock.now += TOOL_STARTUP_MAX_AGE_MS + 1;
    assert.deepEqual(recordedToolStartup(f.registry, "alpha"), { status: "unknown" }, "and when stale: " + JSON.stringify(other));
  }
  refused(() => fixture(t).registry.observe({ ...query("alpha"), value: "", source: { kind: "reader", id: "mcp-readiness/1" } }), /toolStartup/);
  // Two readers that disagree leave it disputed, and it is never shown as the other reader's value.
  const f = fixture(t);
  f.feed.note("alpha", "started");
  f.registry.observe({ ...query("alpha"), value: "listed", source: { kind: "reader", id: "someone-else/1" } });
  assert.equal(recordedToolStartup(f.registry, "alpha").phase, undefined);
});

test("a failing write throws once, then that agent is left alone for a minute and others are not", (t) => {
  const f = fixture(t);
  const observe = f.registry.observe.bind(f.registry);
  let attempts = 0;
  let failing = true;
  f.registry.observe = (o) => {
    attempts++;
    if (failing && o.subject === "alpha") throw Error("ledger busy");
    return observe(o);
  };
  assert.throws(() => f.feed.note("alpha", "listed"), /ledger busy/);
  // Five more reports at the same moment, and heartbeats for a minute: no further attempt, nothing thrown.
  for (let i = 0; i < 5; i++) assert.equal(f.feed.note("alpha", "listed"), false);
  f.clock.now += TOOL_STARTUP_RETRY_MS - 1;
  assert.equal(f.feed.note("alpha", "initialized"), false);
  assert.equal(attempts, 1);
  assert.equal(f.feed.note("beta", "listed"), true, "another agent is unaffected");
  assert.deepEqual(recordedToolStartup(f.registry, "alpha"), { status: "unknown" });
  // After the pause it tries again, and a success clears the pause.
  f.clock.now += 1;
  assert.throws(() => f.feed.note("alpha", "listed"), /ledger busy/);
  failing = false;
  f.clock.now += TOOL_STARTUP_RETRY_MS;
  assert.equal(f.feed.note("alpha", "listed"), true);
  assert.equal(f.feed.note("alpha", "initialized"), true);
  assert.equal(recordedToolStartup(f.registry, "alpha").phase, "initialized");
});

test("the ten minutes run from the last recorded confirmation, not from the last report", (t) => {
  const f = fixture(t);
  f.feed.note("alpha", "listed");
  // Reports every 30 seconds up to 150 s: none is recorded, because the phase did not change within three minutes.
  for (let s = 30; s <= 150; s += 30) {
    f.clock.now = T0 + s * 1000;
    assert.equal(f.feed.note("alpha", "listed"), false);
  }
  f.clock.now = T0 + TOOL_STARTUP_MAX_AGE_MS + 1;
  assert.deepEqual(recordedToolStartup(f.registry, "alpha"), { status: "stale", lastPhase: "listed", at: T0 });
});
