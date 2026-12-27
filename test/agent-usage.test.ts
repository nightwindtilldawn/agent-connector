import test from "node:test";
import { preview, resolveChoice, type Choice } from "../web/src/release-choice.ts";
import { aggregate, usageEdges, amount, series, chargeTotals, periodLabels } from "../web/src/agent-usage.ts";
import type { NativeReleaseView } from "../src/api-types.ts";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { agentUsage } from "../src/agent-usage.ts";

test("Agent usage preserves gaps, mixed request evidence, caches, exact period boundaries and confirmed charges", () => {
  const db = openDb(":memory:");
  try {
    const event = db.prepare("INSERT INTO events VALUES (?, 'private-session', ?, 'model', ?, 6, 5, 3, 2, 1)");
    event.run("claude:m:1", "claude", 100);
    event.run("claude:m:2", "claude", 110);
    event.run("claude:o:3", "claude", 111);
    event.run("delta", "codex", 120);
    event.run("excluded", "codex", 130);
    const charge = db.prepare(
      "INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed,estimate,charged) VALUES(?, 'p','claude',?,'month','strict',20,20,?,?,15,?)",
    );
    charge.run("c", "api", 100, 106, 0);
    charge.run("d", "api", 108, 113, 9);
    charge.run("e", "credits", 110, 118, null);
    charge.run("f", "api", 130, 140, 90);
    const edges = [100, 110, 120, 130];
    const result = agentUsage(db, edges, true);
    assert.deepEqual(
      result.models.sort((a, b) => a.period - b.period).map((m) => [m.period, m.requests, m.input, m.output]),
      [
        [0, 1, 9, 5],
        [1, null, 18, 10],
        [2, null, 9, 5],
      ],
    );
    assert.deepEqual(
      result.charges.map((c) => ({ ...c })).sort((a, b) => a.source.localeCompare(b.source)),
      [
        { integration: "claude", source: "api", cents: 9, pending: 0 },
        { integration: "claude", source: "credits", cents: null, pending: 1 },
      ],
    );
    assert.equal(agentUsage(db, [100, 108], true).charges[0].cents, 0);
    assert.deepEqual(agentUsage(db, edges, false).charges, []);
    assert.deepEqual(agentUsage(db, [1, 100], true), { models: [], charges: [] });
    assert.doesNotMatch(JSON.stringify(result), /private-session|claude:m:/);
  } finally {
    db.close();
  }
});

test("Agent ranges start at local midnight and never convert missing activity to zero", () => {
  for (const n of [1, 7, 30]) {
    const edges = usageEdges(n, new Date("2026-03-08T11:00:00"));
    assert.equal(new Date(edges[0]).getHours(), 0);
    assert.equal(new Date(edges.at(-1) ?? 0).getDate(), 9);
    if (n !== 1) assert.equal(edges.length, n + 1);
    assert.ok(edges.every((v, i) => !i || v > edges[i - 1]));
  }
  assert.equal(aggregate([]), null);
  const row = { agent: "claude", period: 1, model: "m", input: 13, output: 12, requests: 1 };
  assert.deepEqual(aggregate([row, { ...row, requests: null }]), { input: 26, output: 24, tokens: 50, requests: null });
});
test("Team preview never replaces a saved release, crosses setup boundaries or turns on startup", () => {
  const a: Choice = {
    mode: "owner",
    setup: "a",
    id: "owner",
    qualified: true,
    installation: "a",
    account: "private",
    build: "build",
    version: "version",
    model: "m",
    workspace: "a",
    tenant: "personal",
    expires: 1,
  };
  const b: Choice = { ...a, id: "team", mode: "team" };
  const view: NativeReleaseView = { provider: "test", revision: "1", selected: null, choices: [a, b] };
  const ready = (choice: Choice) => choice.qualified;
  const initial = resolveChoice(view, ready);
  assert.equal(initial.chosen?.id, "team");
  assert.equal(view.selected, null);
  assert.equal(view.startup, undefined);
  const other = { ...b, id: "second", setup: "b", workspace: "b" };
  const both = { ...view, choices: [a, b, other] };
  assert.equal(resolveChoice(both, ready).chosen, undefined);
  assert.equal(resolveChoice(both, ready, preview(both.choices, "1", "team", "b")).chosen?.id, "second");
  assert.equal(resolveChoice(both, ready, preview(both.choices, "old", "team", "b")).chosen, undefined);
  assert.equal(resolveChoice(both, ready, { ...initial.state, model: "not-reviewed" }).chosen, undefined);
  assert.equal(resolveChoice({ ...both, selected: "owner" }, ready, initial.state).chosen?.id, "owner");
  assert.equal(resolveChoice({ ...both, selected: "removed" }, ready).chosen, undefined);
  assert.equal(resolveChoice({ ...view, choices: [a, { ...b, qualified: false }] }, ready).chosen?.id, "owner");
  assert.equal(resolveChoice({ ...view, choices: [a, { ...b, qualified: false }] }, ready, initial.state).chosen, undefined);
  assert.deepEqual(resolveChoice({ ...both, startup: { integration: "test", target: "second", enabled: true } }, ready).modes, ["team"]);
  assert.equal(resolveChoice({ ...both, choices: [b, { ...b, id: "collision" }] }, ready, initial.state).chosen, undefined);
});

test("Antigravity response IDs count once while generated or mixed keys stay unknown", () => {
  const db = openDb(":memory:");
  try {
    const insert = db.prepare("INSERT OR REPLACE INTO events VALUES (?, 'antigravity:conv', 'antigravity', 'm', ?, 1, 2, 0, 0, 0)");
    insert.run("antigravity:conv:r1", 10);
    insert.run("antigravity:conv:r1", 10);
    insert.run("antigravity:conv:r2", 11);
    insert.run("antigravity:conv:gen17", 20);
    const rows = agentUsage(db, [10, 20, 30], false).models.sort((a, b) => a.period - b.period);
    assert.deepEqual(
      rows.map((r) => r.requests),
      [2, null],
    );
    assert.equal(aggregate(rows)?.requests, null);
    assert.equal(agentUsage(db, [10, 30], false).models[0].requests, null);
  } finally {
    db.close();
  }
});
test("An offline catalog groups models and still resolves the exact reviewed ID", () => {
  const setup = {
    mode: "owner" as const,
    setup: "same",
    qualified: true,
    installation: "a",
    account: "private",
    build: "build",
    version: "version",
    workspace: "a",
    tenant: "personal",
    expires: 1,
  };
  const list: NativeReleaseView = {
    provider: "Antigravity CLI",
    revision: "r",
    selected: null,
    choices: ["m1", "m2"].map((model) => ({ ...setup, id: "id-" + model, model })),
  };
  const initial = resolveChoice(list, (c) => c.qualified);
  assert.equal(initial.scope.length, 2);
  assert.equal(initial.chosen, undefined);
  assert.equal(resolveChoice(list, (c) => c.qualified, { ...initial.state, model: "m2" }).chosen?.id, "id-m2");
});

test("Chart points keep an absent bucket separate from zero and never impute request counts", () => {
  const example = { agent: "test", period: 0, model: "sample", requests: 0, input: 0, output: 0 };
  const rows = [example, { ...example, period: 2, input: 3100000000, requests: null }, { ...example, period: 2, output: 42, requests: 1 }];
  const points = series(rows, [10, 20, 30, 40]);
  assert.deepEqual(points, [{ input: 0, output: 0, tokens: 0, requests: 0 }, null, { input: 3100000000, output: 42, tokens: 3100000042, requests: null }]);
  assert.equal(amount(0), "0");
  assert.equal(amount(null), "Unavailable");
  assert.equal(amount(points[2]?.tokens, true), (3100000042).toLocaleString());
  assert.notEqual(amount(points[2]?.tokens), amount(points[2]?.tokens, true));
});

test("An unreported charge, a confirmed zero, pending tasks and a mixed total stay distinct", () => {
  const pending = { integration: "example", source: "api" as const, cents: null, pending: 2 };
  const free = { ...pending, cents: 0, pending: 0 };
  assert.deepEqual(chargeTotals([]), { cents: null, pending: 0 });
  assert.deepEqual(chargeTotals([pending]), { cents: null, pending: 2 });
  assert.deepEqual(chargeTotals([free]), { cents: 0, pending: 0 });
  assert.deepEqual(chargeTotals([pending, free, { ...free, cents: 413 }]), { cents: 413, pending: 2 });
});

test("Local hour labels stay unique on both daylight saving transitions", () => {
  for (const date of ["2026-03-08T12:00:00", "2026-11-01T12:00:00"]) {
    const edges = usageEdges(1, new Date(date));
    const labels = periodLabels(edges, true);
    assert.equal(new Set(labels).size, edges.length - 1);
    const duration = 24 + (new Date(edges.at(-1)!).getTimezoneOffset() - new Date(edges[0]).getTimezoneOffset()) / 60;
    assert.equal(labels.length, Math.ceil(duration));
  }
});
