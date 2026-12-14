import { test } from "node:test";
import assert from "node:assert/strict";
import { rank, titleTerms, validateDraft, type SuggestionInput } from "../src/grouping-source.ts";
const sample = (): SuggestionInput => ({
  version: 1,
  draft: "x",
  tasks: [
    { ref: "a", terms: ["search", "index"], neighbors: ["c"], destination: "w1" },
    { ref: "b", terms: ["export", "items"], neighbors: [], destination: "w2" },
    { ref: "c", terms: ["search", "index"], neighbors: ["a"] },
    { ref: "d", terms: ["fetch", "links"], neighbors: ["e"] },
    { ref: "e", terms: ["links", "fetch"], neighbors: ["d"] },
  ],
  subjects: [
    { ref: "s1", held: ["a"], reviewed: [] },
    { ref: "s2", held: ["a", "b"], reviewed: [] },
    { ref: "s3", held: [], reviewed: ["b"] },
    { ref: "s4", held: ["c"], reviewed: [] },
    { ref: "s5", held: ["d"], reviewed: [] },
    { ref: "s6", held: ["a"], reviewed: ["b"] },
  ],
});
test("local ranking needs linked tasks, abstains on ambiguity and never pins a review alone", () => {
  const input = sample(),
    result = validateDraft(input, rank(input));
  assert.deepEqual(
    result.rows.map((r) => r.target),
    ["w1", null, null, "w1", "g0", null],
  );
  assert.deepEqual(result.groups, [{ ref: "g0", name: "fetch links", tasks: ["d", "e"] }]);
  assert.deepEqual(rank(input), result);
  assert.deepEqual(titleTerms(["FILE path/name file foo@bar x123", "file /name x123 example"]), [["file"], ["file"]]);
  input.tasks[2].terms = ["search"];
  assert.equal(rank(input).rows[3].target, null);
  input.tasks[2].neighbors = [];
  assert.equal(rank(input).rows[3].target, null);
});
test("untrusted source cannot supply actions, change scope, cite unrelated work or assign a reviewer", () => {
  const input = sample();
  for (const change of [{ draft: "old" }, { action: "bind" }, { version: 2 }, { groups: [{ ref: "g1", name: "abc", tasks: ["a", "b"] }] }])
    assert.throws(() => validateDraft(input, { ...rank(input), ...change } as ReturnType<typeof rank>));
  for (const change of [{ evidence: ["b"] }, { target: "w2", alternatives: ["w2"] }, { target: "unknown" }, { score: Infinity }, { apply: true }]) {
    const result = rank(input);
    Object.assign(result.rows[0], change);
    assert.throws(() => validateDraft(input, result));
  }
  const result = rank(input);
  Object.assign(result.rows[2], { target: "w2", reason: "direct" });
  assert.throws(() => validateDraft(input, result));
});
test("separate weak second neighbors from ties, keep direct contradictions protected", () => {
  const x = sample();
  x.tasks[1].terms = ["search", "index", "other"];
  x.tasks[2].neighbors.push("b");
  x.tasks[1].neighbors.push("c");
  assert.equal(rank(x, 0.9, 0.1).rows[3].target, "w1");
  assert.equal(rank(x, 0.9, 0.2).rows[3].target, null);
  x.subjects[0].held = ["gone"];
  assert.equal(rank(x).rows[0].target, null);
  assert.throws(() => validateDraft(x, rank(x), true));
  assert.deepEqual(validateDraft(sample(), rank(sample(), 1, 1, true), true), rank(sample(), 1, 1, true));
});
test("verify groups, completeness and local scores and ignore traversal order", () => {
  const x = sample();
  const expected = rank(x);
  assert.deepEqual(rank({ ...x, tasks: [...x.tasks].reverse() }), expected);
  for (const key of ["name", "score", "missing", "neighbors", "common"]) {
    const y = sample(),
      res = rank(y);
    if (key === "name") res.groups[0].name = "arbitrary";
    if (key === "score") res.rows[0].score = 0;
    if (key === "missing") res.rows.pop();
    if (key === "neighbors") y.tasks[3].neighbors.push("a");
    if (key === "common") y.tasks[3].terms = [];
    assert.throws(() => validateDraft(y, res, true));
  }
});
