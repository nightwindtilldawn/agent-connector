// Context selectors (docs/retrieval-and-citations.md §5): a registry of rankers over the unit's visible set, one shared
// packer. Generated data only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { contextSelector, contextSelectorIds, markedSpans, spansWithin } from "../src/knowledge/context-selectors.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads, jsonBytes, TASK_LIFETIME_MS, type ReadUnitGrant } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";
import { contextText, toolResultText } from "../src/tool-text.ts";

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
  /** The packet exactly as released, references included. */
  const release = (query: string, selector?: string, budget = 2048) => {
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
    return result;
  };
  // References name the unit, so compare what was selected and quoted.
  const packet = (query: string, selector?: string, budget = 2048) => release(query, selector, budget).entries.map(({ ref: _ref, ...entry }) => entry);
  return { db, store, submit, edit, remove, release, packet, enrollment, audience, profile, collection, now };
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

test("match spans come from FTS5's own tokenizer, and count only when wholly inside a window", () => {
  assert.deepEqual(markedSpans("a \u0001bb\u0002 c \u0001dd\u0002"), [
    [2, 4],
    [7, 9],
  ]);
  // Code points, not UTF-16 units.
  assert.deepEqual(markedSpans("🙂\u0001x\u0002"), [[1, 2]]);
  const spans = [
    [2, 4],
    [7, 9],
    [12, 15],
  ] as const;
  assert.equal(spansWithin(spans, 0, 20), 3);
  assert.equal(spansWithin(spans, 3, 20), 2);
  assert.equal(spansWithin(spans, 2, 9), 2);
  assert.equal(spansWithin(spans, 2, 8), 1);
  assert.equal(spansWithin(spans, 10, 11), 0);
  // FTS5 folds the long s as it matches it; a JavaScript re-tokenization didn't.
  const [ranked] = contextSelector("fts5-bm25-v1")!.rank(
    [{ source: "s", revision: "r", digest: "d", body: "Readings: ſensor drift, logged.", observedAt: 1 }],
    ["sensor"],
  );
  assert.deepEqual(ranked.hits, [[10, 16]]);
});

test("a code point's escaped size is JSON.stringify's, for every code point", () => {
  for (let c = 0; c <= 0x10ffff; c += c < 0x3000 ? 1 : 97) {
    const point = String.fromCodePoint(c);
    assert.equal(jsonBytes(point), Buffer.byteLength(JSON.stringify(point), "utf8") - 2, `U+${c.toString(16)}`);
  }
});

test("fts5-bm25-v1 breaks ties by later observation, then lower revision id", () => {
  const same = (revision: string, observedAt: number) => ({ source: revision, revision, digest: "d", body: "the same words", observedAt });
  const order = (visible: ReturnType<typeof same>[]) =>
    contextSelector("fts5-bm25-v1")!
      .rank(visible, ["same"])
      .map((c) => c.revision.revision);
  assert.deepEqual(order([same("z", 5), same("a", 5)]), ["a", "z"]);
  assert.deepEqual(order([same("a", 5), same("z", 9)]), ["z", "a"]);
});

/**
 * The reference answer, by brute force over every start with the actual model-visible text: among windows of at least
 * the minimum length, the most matches wholly inside, ties to the earliest start, each start at its longest fit.
 */
function bruteWindow(template: Record<string, unknown>, enrollment: string, body: string, spans: readonly (readonly [number, number])[], budget: number) {
  const points = [...body];
  const n = points.length;
  const bytes = (start: number, end: number) =>
    Buffer.byteLength(
      toolResultText({ authorizedEnrollment: enrollment, entries: [{ ...template, quote: points.slice(start, end).join(""), truncated: true, start, end }] }),
      "utf8",
    );
  let best: { start: number; end: number; hits: number } | null = null;
  for (let start = 0; start < n; start++) {
    let end = start - 1;
    for (let e = start; e <= n; e++) if (bytes(start, e) <= budget) end = e;
    if (end - start < Math.min(80, n)) continue;
    const hits = spans.filter(([a, b]) => a >= start && b <= end).length;
    if (!best || hits > best.hits) best = { start, end, hits };
  }
  return best;
}

test("a cut quote is the best window that fits, matching a brute-force search, across multi-byte text", (t) => {
  const cases = [
    { body: `${"🙂".repeat(40)} sensor sensor ${"🙂".repeat(40)} ${"a".repeat(90)} sensor tail ${"b".repeat(60)}`, query: "sensor" },
    { body: `${"padding ".repeat(20)}needle ${"end ".repeat(20)}`, query: "needle" },
    { body: `${"x ".repeat(60)}ſensor reading ${"y ".repeat(60)}`, query: "sensor" },
    { body: `${"é".repeat(70)} gauge ${"ü".repeat(30)} gauge gauge ${"o".repeat(70)}`, query: "gauge" },
  ];
  for (const { body, query } of cases)
    for (const budget of [620, 700, 820]) {
      const f = setup(t);
      f.submit(body);
      const entries = f.release(query, "fts5-bm25-v1", budget).entries;
      if (entries.length === 1 && !entries[0].truncated) continue;
      const [ranked] = contextSelector("fts5-bm25-v1")!.rank([{ source: "s", revision: "r", digest: "d", body, observedAt: 1 }], [query]);
      // The entry's fields, from a release with room for it; a reference has the same length in every unit.
      const { quote: _q, truncated: _t, start: _s, end: _e, ...template } = f.release(query, "fts5-bm25-v1", 4096).entries[0];
      const best = bruteWindow(template as Record<string, unknown>, f.enrollment, body, ranked.hits, budget);
      const label = `${query} ${budget}`;
      if (!best) {
        assert.deepEqual(entries, [], label);
        continue;
      }
      assert.equal(entries.length, 1, label);
      assert.deepEqual([entries[0].start, entries[0].end], [best.start, best.end], label);
    }
});

test("both selectors fit the budget in the exact model-visible text, for both deliveries, down to the smallest", (t) => {
  const f = setup(t);
  for (let i = 0; i < 30; i++) f.submit(`Record ${i}: the dispatch stick and its reserve, with a note about "quotes" and \\ slashes 🙂. ${"x".repeat(i * 7)}`);
  for (const delivery of ["tool", "push"] as const) {
    const smallest = Math.max(256, Buffer.byteLength(contextText({ authorizedEnrollment: f.enrollment, entries: [] }, delivery), "utf8"));
    for (const selector of SELECTORS)
      for (const budget of [smallest, 700, 1024, 2048, 4096]) {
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
          context: { query: "dispatch stick reserve", budget, selector, delivery },
        };
        f.store.grant(g);
        const result = f.store.context(g, randomUUID(), live, delivery === "push" ? "adapter" : "agent")!;
        assert.ok(result, `${delivery} ${selector} ${budget}`);
        assert.ok(Buffer.byteLength(contextText(result, delivery), "utf8") <= budget, `${delivery} ${selector} ${budget}`);
      }
  }
});

test("fts5-bm25-v1 at the 2,000-revision bound, through packing and release: its time is measured", (t) => {
  const f = setup(t);
  // This disposable population makes 2,000 commits. Sync the WAL at checkpoints during setup
  // and restore the original connection setting before measurement or release.
  const original = f.db.prepare("PRAGMA synchronous").get()!.synchronous;
  f.db.exec("PRAGMA synchronous = NORMAL");
  // Short, dense records rank first and fill the packet; every long one after them must then be skipped.
  for (let i = 0; i < 9; i++) f.submit(`Dispatch reserve ${i}: dispatch reserve.`, false);
  for (let i = 0; i < 1991; i++) f.submit(`Record ${i} mentions the dispatch once. ${"filler words for the bench log ".repeat(50)}`, false);
  const items = f.db
    .prepare("SELECT DISTINCT item FROM knowledge_revisions")
    .all()
    .map((r) => String(r.item));
  for (let i = 0; i < items.length; i += 50) f.store.classify(f.enrollment, f.collection(), items.slice(i, i + 50), true);
  assert.equal(items.length, 2000);
  f.db.exec(`PRAGMA synchronous = ${original}`);
  assert.equal(f.db.prepare("PRAGMA synchronous").get()!.synchronous, original);
  const time = (budget: number, query: string) => {
    const started = performance.now();
    const entries = f.release(query, "fts5-bm25-v1", budget).entries;
    return { entries, ms: performance.now() - started };
  };
  // The nine short records fill the packet so that no minimum quote fits after them: all 1,991 long ones are skipped.
  const skipping = time(4096, "dispatch reserve");
  assert.equal(skipping.entries.length, 9);
  assert.ok(skipping.entries.every((e) => !e.truncated));
  // A query the long records match best: the first is cut, and the packet is full.
  const cutting = time(3000, "filler bench");
  assert.ok(cutting.entries.at(-1)?.truncated);
  t.diagnostic(
    `2,000 visible revisions, released through the packer: ${skipping.ms.toFixed(0)} ms skipping every long record; ${cutting.ms.toFixed(0)} ms cutting one`,
  );
  assert.ok(skipping.ms < 5000 && cutting.ms < 5000);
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

test("the selection run stores only the pinned screened record past the intake screen", async () => {
  const { evaluate } = await import("../experiments/retrieval-selection/select.ts");
  const records = [
    { id: "r1", item: "ops/path", predecessor: null, observedAt: 1, shared: true, body: "Replace the selector at /desk/live.slot in one rename." },
  ];
  const queries = [{ id: "q1", task: { objective: "Replace the selector.", acceptance: ["In one rename."] }, eligible: ["ops/path"] }];
  assert.throws(() => evaluate(records, queries), /sensitive values/);
});

test("the selection run ranks by the fixture's own observation times, not the loading clock", async () => {
  const { evaluate } = await import("../experiments/retrieval-selection/select.ts");
  // Identical bodies tie on bm25; the first inserted is the later observation, so it must lead.
  const records = [
    { id: "r1", item: "ops/later", predecessor: null, observedAt: 5_000, shared: true, body: "The dispatch reserve is kept." },
    { id: "r2", item: "ops/earlier", predecessor: null, observedAt: 2_000, shared: true, body: "The dispatch reserve is kept." },
  ];
  const queries = [{ id: "q1", task: { objective: "Keep the dispatch reserve.", acceptance: ["It is kept."] }, eligible: ["ops/later"] }];
  const result = evaluate(records, queries);
  for (const row of result.rows.filter((r) => r.selector === "fts5-bm25-v1")) assert.equal(row.items[0], "ops/later");
});
