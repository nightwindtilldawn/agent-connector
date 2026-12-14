import { test } from "node:test";
import assert from "node:assert/strict";
import { previewSummary } from "../web/src/groupingMetrics.ts";
test("review counts only explicit choices on suggested destinations and keeps ambiguity separate", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ session: "s" + i, reason: "direct" as const, target: "w" }));
  const decisions = rows.map((r) => r.session);
  const choices = Object.fromEntries(decisions.map((k, i) => [k, i < 3 ? "another" : i === 3 ? "" : "w"]));
  assert.match(
    previewSummary(rows, decisions, choices),
    /100.0% coverage.*30 proposals reviewed · 3 redirected · 1 kept automatic · 10.0% redirected · 0 unreviewed/,
  );
  const small = previewSummary(
    [...rows.slice(0, 6), { session: "manual", target: null, reason: "ambiguous" }, { session: "weak", target: null, reason: "insufficient" }],
    ["s0", "s0", "manual"],
    { s0: "another", manual: "w" },
  );
  assert.match(small, /6 of 8 shown.*1 ambiguous · 1 insufficient.*1 proposal reviewed · 1 redirected.*5 unreviewed/);
  assert.doesNotMatch(small, /%/);
  assert.doesNotMatch(previewSummary([], [], {}), /%|NaN/);
});
