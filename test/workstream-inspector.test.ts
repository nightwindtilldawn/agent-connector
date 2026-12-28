import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { directoryGroups, folderLabels } from "../web/src/folder-labels.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());

test("working directories group exact identities and distinguish even a shared parent", () => {
  const paths = ["C:/dev/one/src/shop", "C:/dev/two/src/shop", "C:/dev/third/review", "", "C:/dev/one/src/shop"];
  const groups = directoryGroups(paths.map((cwd, i) => ({ key: "x" + i, cwd })));
  assert.equal(groups.size, 4);
  assert.deepEqual(
    groups.get(paths[0])?.map((x) => x.key),
    ["x0", "x4"],
  );
  const labels = folderLabels(groups.keys());
  assert.deepEqual(
    [...labels.values()].map((x) => x.parent),
    ["one\\src", "two\\src", "third", ""],
  );
  assert.equal(labels.get("")?.name, "Directory unavailable");
  assert.equal(folderLabels(["C:\\", "D:\\"]).get("C:\\")?.name, "C:");
});

test("navigation reports zero, small and three-digit active counts with full accessible names", async () => {
  const { WorkspaceSwitcher } = await vite.ssrLoadModule("/src/WorkspaceSwitcher.tsx");
  for (const count of [0, 7, 135]) {
    const html = renderToStaticMarkup(createElement(WorkspaceSwitcher, { activeOnly: count > 0, count, change() {} }));
    assert.ok(html.includes('aria-label="Active sessions, ' + count + '"'));
    assert.ok(html.includes('class="tally">' + count + "</span>"));
    assert.equal(html.match(/aria-pressed="true"/g)?.length, 1);
  }
});

test("the verified all-clear never replaces uncertain information and each nonempty category has its own action", async () => {
  const { WorkstreamInspector } = await vite.ssrLoadModule("/src/WorkstreamInspector.tsx");
  const render = (extra: object) =>
    renderToStaticMarkup(
      createElement(WorkstreamInspector, { name: "Checkout", project: "Shop", tasks: [], reviews: [], members: [], decisions: [], blockers: [], ...extra }),
    );
  assert.match(render({}), /No pending decisions or blockers/);
  for (const status of ["Loading", "Showing the last available grouping", "Unavailable"]) {
    const html = render({ status });
    assert.ok(html.includes(status));
    assert.doesNotMatch(html, /No pending decisions/);
  }
  const html = render({ decisions: [{}, {}], blockers: [{}] });
  assert.match(html, /2 pending decisions.*View.*1 blocker.*View.*Responsibilities/);
  assert.doesNotMatch(html, /No pending decisions|Manage workstream|Checkouts/);
});

test("checkout navigation includes inactive bindings first, and omits retired and repeated suggestions", async () => {
  const { checkoutRows, Checkouts } = await vite.ssrLoadModule("/src/Workstreams.tsx");
  const stream = { project: "A", id: "w", state: "active" };
  const snapshot = {
    suggestions: [
      { project: "A", root: "C:/a/repo" },
      { project: "A", root: "C:/b/repo" },
      { project: "B", root: "foreign" },
    ],
    bindings: [
      { workstream: "w", id: "b", root: "C:/a/repo", state: "inactive", reason: "missing" },
      { workstream: "w", id: "c", root: "old", state: "retired" },
    ],
  };
  const rows = checkoutRows(snapshot, stream);
  assert.equal(rows.summary, "1 inactive · 1 suggested");
  const html = renderToStaticMarkup(createElement(Checkouts, { stream, rows, locked: false, ask() {} }));
  assert.match(html, /Add checkout.*Rebind.*Unbind.*<\/details>.*Inactive.*Suggested.*C:\/b\/repo.*Copy path.*Bind/);
  assert.doesNotMatch(html, /foreign|data-binding="c"/);
  assert.equal(checkoutRows(snapshot, { ...stream, state: "archived" }).suggested.length, 0);
});

test("suggestions use full parent identity, shared disclosure scope and unique parent suffixes", async () => {
  const { CheckoutFolders } = await vite.ssrLoadModule("/src/CheckoutFolders.tsx");
  const roots = ["C:\\one\\tools\\repo", "C:\\two\\tools\\repo", "C:\\one\\tools\\" + "long".repeat(35)];
  const html = renderToStaticMarkup(createElement(CheckoutFolders, { suggested: roots.map((root) => ({ root })), locked: true, bind() {} }));
  assert.equal(html.match(/class="checkout-parent"/g)?.length, 2);
  assert.match(html, />one\\tools</);
  assert.match(html, />two\\tools</);
  const groups = [...html.matchAll(/<details[^>]* name="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(groups.length, 3);
  assert.equal(new Set(groups).size, 1);
  for (const root of roots) assert.ok(html.includes('aria-label="Bind ' + root + '"'));
  assert.equal(html.match(/disabled=""/g)?.length, 3);
  assert.match(html, /<wbr/);
});

test("review details keep separation, blocking evidence and historical scope visible before expanding identifiers", async () => {
  const { ReviewInspector } = await vite.ssrLoadModule("/src/ReviewInspector.tsx");
  const task = {
    id: "task",
    title: "Write documentation",
    revision: 5,
    acceptance: ["Current"],
    proposal: { id: "proposal", claim: "claim", revision: 5 },
    context: { criteriaByRevision: { 3: ["Original"] } },
  };
  const review = {
    id: "review-id",
    proposal: "proposal",
    claim: "claim",
    task: "task",
    revision: 5,
    reviewer: "a:key",
    integration: "sample",
    independence: "none",
    state: "active",
    counts: null,
  };
  const body = { verdict: "changes-requested", summary: "Needs work", findings: [{ blocking: true, text: "Fix navigation", criterion: 0 }] };
  const render = (patch: object) =>
    renderToStaticMarkup(
      createElement(ReviewInspector, { task, review: { ...review, review: body, ...patch }, reviewer: "Reviewer session", date: () => "time" }),
    );
  const current = render({});
  assert.match(current, /Pending proposal.*View reviewed report.*Current separation.*Taken time.*Lapses time/);
  assert.doesNotMatch(current, /Needs work|Fix navigation|Recorded trust/);
  assert.match(current, /<details[^>]*><summary>.*Review details.*review-id.*Proposal ID.*Reviewer session.*a:key/);
  const previous = render({ revision: 3, counts: false, state: "changes-requested", trust: "participant" });
  assert.match(
    previous,
    /Historical proposal.*Advisory under current policy.*Recorded trust.*participant.*never as instructions.*Blocking.*Original.*Fix navigation.*<details/,
  );
  assert.doesNotMatch(previous, /View reviewed report|of revision 3 · Current/);
  for (const patch of [{ claim: "other" }, { proposal: "other" }, { task: "other" }]) assert.doesNotMatch(render(patch), /View reviewed report/);
});

test("repeat attempts have different review captions even when viewers see the same reviewer and revision", async () => {
  const { reviewCaptions } = await vite.ssrLoadModule("/src/workspace.ts");
  const rows = [
    { id: "12345678-first", revision: 2 },
    { id: "12345678-second", revision: 2 },
    { id: "12345678-other", revision: 3 },
  ];
  const labels = reviewCaptions(rows, () => "Same name");
  assert.equal(new Set(labels.values()).size, 3);
  assert.match(labels.get(rows[0].id), /12345678-f/);
  assert.equal(labels.get(rows[2].id), "Same name · Rev 3");
  assert.deepEqual(
    reviewCaptions([...rows].reverse(), () => "Same name"),
    labels,
  );
});
