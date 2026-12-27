import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { GroupRow } from "../src/api-types.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { GroupingCard } = await vite.ssrLoadModule("/src/GroupingCards.tsx");
const claim = { task: "docs-1", kind: "claim" as const, revision: 1, claim: "claim-1", proposal: "proposal-1", proposalRevision: 2, accepted: 3 };
const row: GroupRow = { session: "codex:one", target: "a", reason: "direct", children: ["codex:child"], alternatives: ["a"], evidence: [claim] };
const view = {
  titleOf: () => "Documentation",
  label: (id: string) => "Documentation · " + id,
  personFor: () => ({ agent: "codex" }),
  archiveOwner: new Map(),
  tasks: [{ id: "docs-1", title: "Update guides" }],
};
const options = [
  { id: "a", name: "Guides" },
  { id: "b", name: "Examples" },
];
const draw = (changes: Partial<GroupRow>, choice = "", sourceId?: string) =>
  renderToStaticMarkup(
    createElement(GroupingCard, {
      view,
      row: { ...row, ...changes },
      source: sourceId ? "Guides" : "Unassigned",
      sourceId,
      options,
      name: (id: string) => options.find((o) => o.id === id)?.name ?? "Proposed",
      choice,
    }),
  );

test("the grouping card defaults to automatic, shows historical evidence and distinguishes redirects", () => {
  const html = draw({});
  assert.match(html, /Pin here/);
  assert.match(html, /Automatic · Unreviewed/);
  for (const part of [
    "Update guides",
    "codex:child",
    "Task · docs-1",
    "revision 1 · claim claim-1",
    "Proposal · proposal-1 · revision 2",
    "Accepted at revision 3",
  ])
    assert.ok(html.includes(part), part);
  assert.match(draw({}, "automatic"), /Reviewed · Keep automatic/);
  assert.match(draw({}, "b"), /Redirect to Examples/);
  assert.match(draw({}, "a"), /checked="" value="here"|value="here" checked=""/);
});
test("an ambiguous claim can be redirected, but a review alone has no pin controls", () => {
  const ambiguous = draw({ reason: "ambiguous", target: null, alternatives: ["a", "b"] });
  assert.match(ambiguous, /Alternatives · Guides, Examples/);
  assert.doesNotMatch(ambiguous, /<select/);
  assert.match(ambiguous, /Pin elsewhere/);
  assert.match(ambiguous, /disabled=""[^>]*value="here"|value="here"[^>]*disabled=""/);
  const review = draw({ reason: "insufficient", target: null, evidence: [{ ...claim, kind: "review", review: "review-1" }] });
  assert.match(review, /Review · review-1/);
  assert.doesNotMatch(review, /Pin here|<select/);
  const proposed = draw({ reason: "cluster", target: "g0", alternatives: ["g0"] });
  assert.match(proposed, /Select this new workstream/);
  assert.match(proposed, /disabled=""[^>]*value="here"|value="here"[^>]*disabled=""/);
});

test("same workstream by ID is shown once, and equal labels never establish identity", () => {
  const same = draw({}, "", "a");
  assert.match(same, /Already here/);
  assert.equal(same.match(/Guides/g)?.length, 1);
  assert.doesNotMatch(same, /<select/);
  assert.equal(same.match(/type="radio"/g)?.length, 3);
  const other = draw({}, "", "b");
  assert.doesNotMatch(other, /Already here/);
  assert.match(other, /Current.*Guides.*Suggested.*Guides/);
  assert.match(draw({}, "b"), /Destination.*Examples/);
});
