import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { BillingView, Rule } from "../src/billing-types.ts";
import {
  assessDraft,
  describeRule,
  editDraft,
  keepDraft,
  recordDraft,
  refreshDrafts,
  startDraft,
  type BillingDraft,
  type Drafts,
} from "../web/src/billing-draft.ts";

const subscription: Rule = { mode: "subscription", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
const monitored: Rule = { mode: "monitored", monthlyCents: 1200, taskCents: 500, stopPercent: 75, sources: ["credits", "api"] };
function fixture(): BillingView {
  return {
    revision: 23,
    editable: true,
    month: "2026-12",
    rule: subscription,
    providers: ["first", "second"].map((id) => ({
      id,
      name: id,
      override: null,
      notes: [],
      providerManaged: true,
      strict: [],
      monitored: [],
      charged: 0,
      reserved: 0,
      pending: 0,
      blocked: false,
      usage: [],
    })),
  };
}
const accept = (draft: BillingDraft) => ({ ...draft, accepted: true });
const drafts = (...items: BillingDraft[]): Drafts => new Map(items.map((item) => [item.provider, item]));

test("Billing uses staged inputs and Settings follows the rendered tab direction", () => {
  const source = (file: string) => readFileSync(new URL(`../web/src/${file}.tsx`, import.meta.url), "utf8");
  const billing = source("BillingSettings");
  assert.doesNotMatch(billing, /<Switch\b/, "staged changes must never look immediate");
  assert.doesNotMatch(billing, /key=\{view.revision\}/, "an unrelated save must not remount all editors");
  assert.doesNotMatch(source("Settings"), /aria-orientation="vertical"/, "the tab strip changes axis at compact widths");
});

test("dirty compares normalized dollars, source sets and inheritance separately from the effective policy", () => {
  const view = fixture();
  view.rule = monitored;
  const draft = editDraft(startDraft(view), { monthly: "012.0", task: "05", sources: ["api", "credits"] });
  assert.equal(assessDraft(view, draft).changed, false);
  assert.equal(assessDraft(view, draft).change, undefined);
  const custom = editDraft(startDraft(view, view.providers[0]), { inherit: false });
  assert.equal(assessDraft(view, custom).changed, true, "creating an equal override still changes future inheritance");
  assert.equal(assessDraft(view, custom).change, undefined);
  assert.deepEqual(assessDraft(view, accept(custom)).change, { revision: 23, provider: "first", rule: monitored, acceptOvershoot: true });
  assert.equal(assessDraft(view, editDraft(custom, { inherit: true })).changed, false);
  assert.equal(describeRule(monitored), "Monitored Budget · $5.00 per task · $12.00 monthly · Stop at 75% · Purchased credits, API billing");
});

test("an invalid amount or threshold stays visible across reads but never produces a write", () => {
  const view = fixture();
  const valid = editDraft(startDraft(view), { mode: "monitored", monthly: "9999999999.99", task: "0.01", percent: "1" });
  assert.equal(assessDraft(view, accept(valid)).change?.rule?.monthlyCents, 999999999999);
  for (const edit of [
    { monthly: "-1" },
    { monthly: "1." },
    { monthly: "" },
    { monthly: "10000000000" },
    { monthly: "2.008" },
    { monthly: "0", task: "1" },
    { task: "1e2" },
    { task: "0x01" },
    { percent: "0" },
    { percent: "100" },
    { percent: "099" },
    { percent: "1.2" },
  ]) {
    const bad = accept(editDraft(valid, edit));
    const state = assessDraft(view, bad);
    assert.ok(state.changed && !state.valid && !state.change, JSON.stringify(edit));
    assert.equal(refreshDrafts(view, structuredClone(view), drafts(bad)).get(null), bad);
  }
  const switched = editDraft(editDraft(valid, { percent: "bad" }), { mode: "strict" });
  assert.equal(assessDraft(view, switched).change?.rule?.stopPercent, 80, "no hidden invalid field");
  view.rule = { ...monitored, mode: "strict" };
  const thresholdOnly = editDraft(startDraft(view), { mode: "monitored", percent: "95" });
  assert.equal(assessDraft(view, editDraft(thresholdOnly, { mode: "strict" })).changed, false, "no hidden threshold change");
});

test("monitoring consent covers only the chosen amounts, sources, mode, threshold and inheritance", () => {
  const view = fixture();
  const draft = accept(editDraft(startDraft(view), { mode: "monitored", monthly: "20", task: "2" }));
  assert.deepEqual(assessDraft(view, draft).change, {
    provider: null,
    revision: 23,
    rule: { mode: "monitored", monthlyCents: 2000, taskCents: 200, stopPercent: 80, sources: [] },
    acceptOvershoot: true,
  });
  const edits: Parameters<typeof editDraft>[1][] = [{ monthly: "21" }, { task: "0" }, { sources: ["api"] }, { percent: "85" }];
  for (const edit of edits) {
    const changed = editDraft(draft, edit);
    assert.equal(changed.accepted, false);
    assert.equal(assessDraft(view, changed).change, undefined);
  }
  assert.deepEqual(assessDraft(view, editDraft(draft, { mode: "strict" })).change, {
    provider: null,
    revision: 23,
    rule: { mode: "strict", monthlyCents: 2000, taskCents: 200, stopPercent: 80, sources: [] },
  });
  assert.equal(assessDraft(view, editDraft(draft, { mode: "subscription" })).changed, false);
  view.rule = monitored;
  view.providers[0].override = subscription;
  const inherit = editDraft(startDraft(view, view.providers[0]), { inherit: true });
  assert.equal(assessDraft(view, inherit).change, undefined);
  assert.deepEqual(assessDraft(view, accept(inherit)).change, { provider: "first", revision: 23, rule: null, acceptOvershoot: true });
  assert.equal(editDraft(accept(inherit), { inherit: false }).accepted, false);
});

test("provider-managed changes need a supported override and separate scoped acceptance", () => {
  const view = fixture();
  const fields = { mode: "provider", inherit: false } as const;
  const draft = editDraft(startDraft(view, view.providers[0]), fields);
  assert.equal(assessDraft(view, draft).change, undefined);
  assert.deepEqual(assessDraft(view, accept(draft)).change, {
    provider: "first",
    revision: 23,
    rule: { ...subscription, mode: "provider" },
    acceptProviderBilling: true,
  });
  assert.equal(assessDraft(view, accept(editDraft(startDraft(view), fields))).change, undefined, "never global");
  assert.equal(assessDraft(view, { ...accept(draft), provider: "second" }).change, undefined, "different provider");
  const second = editDraft(startDraft(view, view.providers[1]), fields);
  const active = recordDraft(drafts(accept(draft)), second);
  assert.equal(active.get("first")?.accepted, false, "changing editors resets the previous consent");
  assert.equal(assessDraft(view, active.get("first")!).change, undefined);
  assert.equal(assessDraft(view, active.get("second")!).change, undefined);
  const unsupported = fixture();
  unsupported.providers[0].providerManaged = false;
  const changed = refreshDrafts(view, unsupported, drafts(accept(draft))).get("first")!;
  assert.equal(changed.accepted, false);
  assert.equal(assessDraft(unsupported, accept(keepDraft(unsupported, changed))).change, undefined);
  const readonly = { ...view, editable: false };
  assert.equal(assessDraft(readonly, accept(draft)).change, undefined);
  const held = refreshDrafts(view, readonly, drafts(accept(draft)));
  assert.equal(held.get("first")!.accepted, false);
  assert.equal(assessDraft(view, refreshDrafts(readonly, view, held).get("first")!).change, undefined, "restoring access never revives consent");
});

test("saving one scope preserves other dirty fields, requires review and resets consent even on an unrelated revision", () => {
  const view = fixture();
  const defaults = editDraft(startDraft(view), { mode: "strict", monthly: "10" });
  const first = accept(editDraft(startDraft(view, view.providers[0]), { mode: "monitored", inherit: false, monthly: "5.20" }));
  const second = editDraft(startDraft(view, view.providers[1]), { mode: "strict", inherit: false, task: "0." });
  const initial = drafts(defaults, first, second);
  const next = fixture();
  next.rule = assessDraft(view, defaults).change!.rule!;
  next.revision++;
  const kept = refreshDrafts(view, next, initial);
  assert.deepEqual([...kept.keys()], ["first", "second"]);
  const other = kept.get("first")!;
  assert.equal(other.monthly, "5.20");
  assert.equal(kept.get("second")!.task, "0.");
  assert.equal(other.accepted, false);
  assert.equal(assessDraft(next, other).current, next.rule);
  assert.equal(assessDraft(next, accept(other)).change, undefined, "cannot submit against new revision before explicit reconciliation");
  const reviewed = keepDraft(next, other);
  assert.equal(assessDraft(next, reviewed).change, undefined, "review does not grant consent");
  const saved = assessDraft(next, accept(reviewed)).change!;
  assert.equal(saved.revision, 24);
  assert.equal(saved.rule?.monthlyCents, 520);
  const external = structuredClone(next);
  external.revision++;
  assert.equal(assessDraft(external, accept(reviewed)).change, undefined);
  external.providers[0].override = saved.rule;
  assert.equal(refreshDrafts(next, external, kept).has("first"), false, "effective policy now matches the draft");
});

test("provider removal preserves a draft under its own id, without reusing consent when that provider returns", () => {
  const view = fixture();
  const first = accept(editDraft(startDraft(view, view.providers[0]), { mode: "provider", inherit: false }));
  const usage = structuredClone(view);
  usage.providers[0].charged = 35;
  assert.equal(refreshDrafts(view, usage, drafts(first)).get("first"), first);
  const absent = { ...view, providers: [view.providers[1]] };
  const held = refreshDrafts(view, absent, drafts(first));
  const missing = held.get("first")!;
  assert.equal(assessDraft(absent, missing).current, undefined);
  assert.equal(assessDraft(absent, missing).change, undefined);
  const returned = refreshDrafts(absent, view, held).get("first")!;
  assert.ok(!returned.accepted && assessDraft(view, returned).stale);
  assert.equal(assessDraft(view, keepDraft(view, returned)).change, undefined);
});
