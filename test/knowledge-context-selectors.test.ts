// Context selectors (docs/retrieval-and-citations.md §5): a registry of rankers over the unit's visible set, one shared
// packer. Generated data only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { bestWindow, contextSelector, contextSelectorIds } from "../src/knowledge/context-selectors.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads, TASK_LIFETIME_MS, type ReadUnitGrant } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";
import { toolResultText } from "../src/tool-text.ts";

const live = () => true;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const SELECTORS = ["substring-v1", "fts5-bm25-v1"];

function setup(t: TestContext) {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "ac-select-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const db = openDb(join(dir, "test.db"));
  t.after(() => {
    db.close();
    const target = realpathSync.native(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith("ac-select-"));
    rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  });
  const p = new Projects(db).register(workspace);
  assert.ok(p.ok);
  const enrollment = randomUUID(),
    audience = randomUUID(),
    profile = sha("generated selector profile");
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: p.root });
  const curation = new OwnerCuration(db, owner);
  const now = Date.now();
  const store = new ClaudeTaskReads(db, undefined, () => now);
  store.configure(enrollment, { name: "Generated evidence", audience, includeNew: false }, null);
  store.setTrust(profile, null);
  const collection = () => store.view(enrollment).collection!.id;
  /** A new item, shared with the unit's collection or kept from it. */
  const submit = (body: string, shared = true) => {
    const id = randomUUID();
    curation.change({ action: "submit", enrollment, id, item: id, predecessor: null, body });
    if (shared) store.classify(enrollment, collection(), [id], true);
    return id;
  };
  const edit = (item: string, body: string) =>
    curation.change({ action: "correct", enrollment, id: randomUUID(), item, predecessor: item, body, grounds: "Generated correction." });
  const remove = (item: string) => curation.change({ action: "delete", enrollment, id: randomUUID(), item, predecessor: item });
  const packet = (query: string, selector?: string, budget = 2048) => {
    const g: ReadUnitGrant = {
      unit: randomUUID(),
      enrollment,
      audience,
      profile,
      epoch: store.view(enrollment).epoch!,
      collection: collection(),
      launchedAt: now,
      expiresAt: now + TASK_LIFETIME_MS,
      operations: ["context"],
      context: { query, budget, ...(selector && { selector }) },
    };
    store.grant(g);
    const result = store.context(g, randomUUID(), live);
    assert.ok(result);
    // References name the unit, so compare what was selected and quoted.
    return result.entries.map(({ ref: _ref, ...entry }) => entry);
  };
  return { db, store, submit, edit, remove, packet, enrollment, audience, profile, collection, now };
}

test("selectors are registered by id; a grant naming an unknown one is refused, and the default is the baseline", (t) => {
  assert.deepEqual(contextSelectorIds(), SELECTORS);
  const f = setup(t);
  f.submit("Generated dispatch stick reserve.");
  const base = {
    enrollment: f.enrollment,
    audience: f.audience,
    profile: f.profile,
    epoch: f.store.view(f.enrollment).epoch!,
    collection: f.collection(),
    launchedAt: f.now,
    expiresAt: f.now + TASK_LIFETIME_MS,
    operations: ["context"] as ReadUnitGrant["operations"],
  };
  assert.throws(() => f.store.grant({ ...base, unit: randomUUID(), context: { query: "dispatch stick", budget: 2048, selector: "bm25-v0" } }));
  assert.throws(() => f.store.grant({ ...base, unit: randomUUID(), context: { query: "dispatch stick", budget: 2048, selector: 3 as never } }));
  assert.deepEqual(f.packet("dispatch stick"), f.packet("dispatch stick", "substring-v1"));
});

test("for both selectors, revisions the unit can't see never change its packet", (t) => {
  for (const selector of SELECTORS) {
    const f = setup(t);
    f.submit("The dispatch stick keeps a reserve of 64 MiB for the verification sheet.");
    f.submit("A returning stick allows 8 MiB of overhead before it is flagged.");
    f.submit("Lid close and resume on the visitor login shows the welcome wheel.");
    const before = f.packet("dispatch stick reserve", selector);
    assert.ok(before.length > 0);
    // Unseen revisions full of the query's terms: they would change bm25's statistics, and the ranking, if they leaked.
    const hidden = [f.submit("stick stick stick dispatch dispatch reserve reserve", false), f.submit("reserve reserve reserve stick", false)];
    assert.deepEqual(f.packet("dispatch stick reserve", selector), before, selector);
    f.edit(hidden[0], "dispatch reserve stick, edited");
    f.remove(hidden[1]);
    assert.deepEqual(f.packet("dispatch stick reserve", selector), before, selector);
  }
});

test("for both selectors, a fixed visible set and query give the same packet, and a deleted revision is never named", (t) => {
  for (const selector of SELECTORS) {
    const f = setup(t);
    const gone = f.submit("Dispatch stick reserve, an old rule that was deleted.");
    f.submit("The dispatch stick keeps a reserve of 64 MiB.");
    f.remove(gone);
    const first = f.packet("dispatch stick reserve", selector);
    assert.deepEqual(f.packet("dispatch stick reserve", selector), first);
    assert.ok(first.every((e) => e.source !== gone));
  }
});

test("bm25 ranks a rare term above a common one; the baseline counts distinct terms, newest first", (t) => {
  const f = setup(t);
  const rare = f.submit("The headroom rule for the courier pouch.");
  for (let i = 0; i < 6; i++) f.submit(`Edition ${i} goes on the shelf.`);
  const common = f.submit("Each edition goes on the shelf by the door.");
  const fts = f.packet("headroom edition", "fts5-bm25-v1");
  assert.equal(fts[0].source, rare);
  const base = f.packet("headroom edition", "substring-v1");
  // One term each: the newest wins.
  assert.equal(base[0].source, common);
});

test("query text reaches FTS5 only as quoted terms", (t) => {
  const f = setup(t);
  f.submit("Near the stick, column body.");
  for (const query of ['NEAR(stick body) OR "x"', "body:stick* AND -column", "stick^ ) ( {body}"])
    assert.doesNotThrow(() => f.packet(query, "fts5-bm25-v1"), query);
});

test("a quote that doesn't fit is the window with the most query terms; the baseline keeps the prefix", (t) => {
  const f = setup(t);
  const filler = "The bench crew logged an ordinary day without any events worth noting. ".repeat(12);
  const body = `${filler}The dispatch stick needs a 64 MiB reserve for the verification sheet.`;
  f.submit(body);
  for (const selector of SELECTORS) {
    const [entry] = f.packet("dispatch reserve verification", selector, 700);
    assert.equal(entry.truncated, true);
    assert.equal(entry.quote, [...body].slice(entry.start, entry.end).join(""));
    if (selector === "substring-v1") assert.equal(entry.start, 0);
    else {
      assert.ok(entry.start! > 0);
      assert.match(entry.quote, /dispatch stick needs a 64 MiB reserve/);
    }
  }
});

test("the window finder: whole words only, folded as FTS5 folds them, ties to the earliest, inside the body", () => {
  const at = bestWindow("café one two CAFE three four café", ["cafe"]);
  assert.equal(at(4), 0);
  assert.equal(at(100), 0);
  const body = "aa bb cafe dd ee ff gg cafe hh cafe";
  // A 16-point window can hold "cafe hh cafe" (two hits) only near the end.
  const start = bestWindow(body, ["cafe"])(16);
  assert.equal(
    [...body]
      .slice(start, start + 16)
      .join("")
      .match(/cafe/g)?.length,
    2,
  );
  assert.ok(start + 16 <= body.length);
  // A term inside a longer word is not a hit.
  assert.equal(bestWindow("cafeteria cafe", ["cafe"])(4), 10);
});

test("both selectors fit the budget in the exact model-visible text", (t) => {
  const f = setup(t);
  for (let i = 0; i < 30; i++) f.submit(`Record ${i}: the dispatch stick and its reserve, with a note about "quotes" and \\ slashes. ${"x".repeat(i * 7)}`);
  for (const selector of SELECTORS)
    for (const budget of [256, 1024, 2048, 4096]) {
      const g: ReadUnitGrant = {
        unit: randomUUID(),
        enrollment: f.enrollment,
        audience: f.audience,
        profile: f.profile,
        epoch: f.store.view(f.enrollment).epoch!,
        collection: f.collection(),
        launchedAt: f.now,
        expiresAt: f.now + TASK_LIFETIME_MS,
        operations: ["context"],
        context: { query: "dispatch stick reserve", budget, selector },
      };
      f.store.grant(g);
      const result = f.store.context(g, randomUUID(), live)!;
      assert.ok(Buffer.byteLength(toolResultText(result), "utf8") <= budget, `${selector} ${budget}`);
    }
});

test("fts5-bm25-v1 at the 2,000-revision bound: its time is measured", (t) => {
  const visible = Array.from({ length: 2000 }, (_, i) => ({
    source: `s${i}`,
    revision: `r${i}`,
    digest: "d",
    body: `Record ${i} about ${i % 7 === 0 ? "dispatch" : "shelf"} and ${i % 11 === 0 ? "reserve" : "door"}. ${"filler words ".repeat(40)}`,
    observedAt: i,
  }));
  const selector = contextSelector("fts5-bm25-v1")!;
  const started = performance.now();
  const ranked = selector.rank(visible, ["dispatch", "reserve"]);
  const ms = performance.now() - started;
  t.diagnostic(`fts5-bm25-v1 ranked 2,000 revisions in ${ms.toFixed(1)} ms`);
  assert.ok(ranked.length > 0);
  assert.ok(ranked[0].revision.body.includes("dispatch") && ranked[0].revision.body.includes("reserve"));
});

test("the selection run scores recall of eligible items exactly, checks scope, and keeps the baseline on a tie", async () => {
  const { evaluate } = await import("../experiments/retrieval-selection/select.ts");
  const at = (i: number) => 1_772_452_800_000 + i;
  const records = [
    { id: "r1", item: "ops/reserve", predecessor: null, observedAt: at(1), shared: true, body: "Old rule: the dispatch reserve is 8 MiB." },
    { id: "r2", item: "ops/reserve", predecessor: "r1", observedAt: at(2), shared: true, body: "The dispatch reserve is 64 MiB on every stick." },
    { id: "r3", item: "ops/hidden", predecessor: null, observedAt: at(3), shared: false, body: "Dispatch reserve dispatch reserve, never shared." },
    { id: "r4", item: "ops/envelope", predecessor: null, observedAt: at(4), shared: true, body: "The envelope holds the edition number." },
  ];
  const queries = [
    { id: "q1", task: { objective: "Set the dispatch reserve.", acceptance: ["The stick keeps the reserve."] }, eligible: ["ops/reserve"] },
    { id: "q2", task: { objective: "Fill the envelope.", acceptance: ["The edition number goes in."] }, eligible: ["ops/envelope", "r2"] },
  ];
  const result = evaluate(records, queries);
  // Two queries × two budgets × two harnesses per selector.
  for (const selector of SELECTORS) {
    const summary = result.summary[selector];
    assert.equal(summary.cells, 8);
    assert.equal(summary.violations, 0);
    // q1 finds its one item; q2 finds the envelope, not the reserve record its query doesn't name: 1 and 1/2.
    assert.equal(summary.meanRecall, 0.75);
  }
  assert.equal(result.chosen, "substring-v1");
  assert.ok(result.rows.every((r) => !r.items.includes("ops/hidden")));
});
