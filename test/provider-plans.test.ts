import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { previewPlan, sessionPlans } from "../experiments/provider-plans.ts";
import { hasTranscriptSource, type PlanAdapter } from "../src/run-plan.ts";
import { planViewFromEngine } from "../web/src/plan-view.ts";

function acp(entries: unknown, sessionId = "root") {
  return { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "plan", entries } } };
}

function muse(viewCursor: string, revision: number, items: unknown, sessionId = "root") {
  return { jsonrpc: "2.0", method: "session/todoListChanged", params: { sessionId, viewCursor, revision, items } };
}

for (const provider of ["antigravity-acp", "muse"] as const) {
  const snapshot = (rows: unknown, key: string, session = "root") => (provider === "muse" ? muse(key, 1, rows, session) : acp(rows, session));
  const step = (text: string, status: string) => (provider === "muse" ? { text, status } : { content: text, status });
  const start = snapshot([step(" Read ", provider === "muse" ? "inProgress" : "in_progress"), step("Write", "pending")], "a");
  const finish = snapshot([step("Read", "completed")], "b");
  const clear = snapshot([], "c");

  test(provider + " applies whole snapshots, clears and restarts in the session Plan view", () => {
    const frames = [start, start, finish, clear, snapshot([step("Next", "pending")], "d")];
    const view = previewPlan(provider, "root", frames);
    assert.deepEqual(planViewFromEngine(JSON.parse(JSON.stringify(view))), view);
    assert.equal(view.run, null);
    assert.equal(view.previous, null);
    assert.equal(view.plan?.scope, "session");
    const revisions = view.plan.revisions;
    assert.deepEqual(
      revisions.map((r) => r.steps.map((s) => [s.text, s.status])),
      [
        [
          ["Read", "in_progress"],
          ["Write", "pending"],
        ],
        [["Read", "completed"]],
        [],
        [["Next", "pending"]],
      ],
    );
    assert.equal(revisions[0].steps[0].id, revisions[1].steps[0].id);
    assert.equal(revisions[1].steps[0].source, revisions[1].source);
    assert.ok(revisions.every((r) => !hasTranscriptSource(r.source) && r.via === start.method));
    assert.deepEqual(previewPlan(provider, "root", frames), view);
  });

  test(provider + " isolates the selected session, provider and notification kind", () => {
    const child = snapshot([step("Child", "completed")], "a", "child");
    const frames = [
      child,
      { ...start, id: 1 },
      { ...start, result: {} },
      { ...start, error: {} },
      { ...start, jsonrpc: "1.0" },
      { ...start, method: "other" },
      null,
      7,
      provider === "muse" ? acp([]) : muse("a", 1, []),
    ];
    assert.equal(previewPlan(provider, "root", frames).plan, null);
    assert.equal(previewPlan(provider, "child", [...frames, start]).plan?.revisions[0].steps[0].text, "Child");
    assert.equal(previewPlan(provider, "root", [...frames, start]).plan?.revisions[0].steps[0].text, "Read");
    assert.throws(() => previewPlan(provider, " ", frames), /session/);
  });

  test(provider + " rejects partial and malformed replacements atomically and accepts the next valid one", () => {
    const good = step("Keep", "pending");
    const invalid = [
      null,
      {},
      [null],
      [good, step("Bad", "cancelled")],
      [step("X", provider === "muse" ? "in_progress" : "inProgress")],
      [step(" ", "pending")],
      [step("a\nb", "pending")],
      [step("a".repeat(201), "pending")],
      Array(31).fill(good),
    ];
    const rejected: number[] = [];
    const frames = [start, ...invalid.map((rows) => snapshot(rows, "b"))];
    assert.deepEqual(
      previewPlan(provider, "root", frames, (i) => rejected.push(i)),
      previewPlan(provider, "root", [start]),
    );
    assert.deepEqual(
      rejected,
      invalid.map((_, i) => i + 1),
    );
    const view = previewPlan(provider, "root", [...frames, finish]);
    assert.equal(view.plan?.revisions.length, 2);
    assert.equal(view.plan.revisions[1].steps[0].status, "completed");
  });

  test(provider + " command skips broken JSON and unsupported steps without printing rejected content", () => {
    const input = [JSON.stringify(start), "{PRIVATE", JSON.stringify(snapshot([step("PRIVATE", "unknown")], "b")), JSON.stringify(finish)].join("\r\n");
    const result = spawnSync(process.execPath, ["experiments/provider-plans.ts", provider, "root"], { input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/);
    assert.match(result.stderr, /line 2: Invalid JSON/);
    assert.match(result.stderr, /line 3: Unsupported status/);
    assert.equal(JSON.parse(result.stdout).plan.revisions[1].steps[0].status, "completed");
  });
}

test("Muse keeps cursor order across revision resets and rejects conflicting replays without consuming later updates", () => {
  const items = [{ text: "Read", status: "inProgress" }];
  const first = muse("z", 4, items);
  const same = muse("x", 5, items);
  const clear = muse("a", 1, []);
  const rejected: number[] = [];
  const frames = [first, same, clear, first, same, muse("z", 6, []), muse("", 7, items), muse("b", 8, items)];
  const { plan } = previewPlan("muse", "root", frames, (i) => rejected.push(i));
  assert.deepEqual(rejected, [5, 6]);
  assert.deepEqual(
    plan?.revisions.map((r) => r.steps.length),
    [1, 0, 1],
  );
});

test("a third checklist format uses the same PlanAdapter and unchanged Plan view", () => {
  const reader: PlanAdapter = sessionPlans({ method: "example/list", select: (p) => ({ rows: p.tasks }), text: "label", active: "working" }, "example", () =>
    assert.fail("valid fixture"),
  );
  reader.read({ jsonrpc: "2.0", method: "example/list", params: { sessionId: "example", tasks: [{ label: "Test", status: "working" }] } }, 0);
  const view = planViewFromEngine(reader.plan.view());
  assert.equal(view.plan?.revisions[0].steps[0].status, "in_progress");
  assert.equal(view.plan.revisions[0].via, "example/list");
});
