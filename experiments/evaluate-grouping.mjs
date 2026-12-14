// node experiments/evaluate-grouping.mjs — generated, project-disjoint examples only.
import { checkInput, rank, titleTerms, validateDraft } from "../src/grouping-source.ts";
import { createHash } from "node:crypto";
const hash = (s) =>
  createHash("sha256")
    .update("frozen-v1:" + s)
    .digest("hex");
function project(i) {
  const letters = hash(String(i)).replace(/[0-9]/g, "").slice(0, 10);
  const a = letters + " search indexing",
    b = letters + " budget reports",
    c = letters + " offline storage";
  const titles = [
    a,
    b,
    a + " refresh",
    c + " pull",
    c + " push",
    a + " restore",
    "refresh reports",
    a + " refresh",
    a + " refresh stale",
    a + " restore stale",
    a + " cleanup",
  ];
  const edges = [
    [0, 2],
    [0, 5],
    [3, 4],
    [1, 6],
    [0, 7],
    [0, 8],
    [0, 9],
  ];
  // Relevance is known from generated work roles, including cross-cutting dependencies and misleading wording.
  const terms = titleTerms(titles);
  const tasks = titles.map((_, j) => ({
    ref: String(j),
    terms: terms[j],
    neighbors: edges.filter((x) => x.includes(j)).map((x) => String(x.find((k) => k !== j))),
    destination: j === 0 ? "w0" : j === 1 ? "w1" : undefined,
  }));
  const labels = ["w0", "w1", "w0", "g0", "g0", null, null, "w0", i % 4 ? "w0" : null, "w0", null, null, null, null, null, null];
  const subjects = labels.map((_, j) => ({
    ref: "s" + j,
    held: j === 11 ? ["0", "1"] : j === 12 ? ["0"] : j >= 13 ? [] : [String(j)],
    reviewed: j === 12 ? ["1"] : j === 13 ? ["0"] : [],
  }));
  // Vary the independent task vocabulary and graph for each project. No label is supplied to the classifier.
  if (i % 3 === 0) {
    tasks[2].terms = terms[0];
    tasks[7].terms = terms[0];
  }
  if (i % 5 === 0) {
    tasks[9].neighbors = [];
    tasks[0].neighbors = tasks[0].neighbors.filter((id) => id !== "9");
  }
  return { input: { version: 1, draft: hash("draft" + i), tasks, subjects }, labels, expectedGroups: [["3", "4"]] };
}
// Frozen holdout: random topic lexicons, varying project sizes and independently assigned roles.
// Cross-topic dependencies and mismatched vocabulary are deliberately included. No threshold tuning on this split.
function heldOut(i) {
  let seed = 800202 + i;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const words = Array.from({ length: 6 }, (_, j) =>
    hash("fresh" + i + "." + j)
      .replace(/\d/g, "")
      .slice(0, 15)
      .match(/.{3}/g),
  );
  const titles = words.map((v) => v.slice(0, 3).join(" "));
  const edges = [],
    subjects = [],
    labels = [];
  for (let n = 0; n < 12 + (i % 13); n++) {
    const topic = Math.floor(rand() * 6),
      other = (topic + 1) % 6,
      role = Math.floor(rand() * 10),
      id = titles.length;
    const source = role === 7 ? other : topic;
    titles.push(words[source].slice(0, rand() < 0.35 ? 4 : 3).join(" "));
    if (role !== 8) edges.push([topic, id]);
    if (role === 9) edges.push([other, id]);
    const ref = String(id),
      held = role === 0 ? [] : role === 1 ? [String(topic), String(other)] : role === 2 ? [String(topic)] : [ref];
    subjects.push({ ref: "s" + n, held, reviewed: role === 0 ? [String(topic)] : [] });
    labels.push(role === 0 || role === 1 ? null : "w" + topic);
  }
  const g = titles.length;
  titles.push("custom policy history", "custom policy data", titles[0] + " " + titles[1], titles[0]);
  edges.push([g, g + 1], [0, g + 2], [1, g + 2], [0, g + 3]);
  for (let j = 0; j < 4; j++) subjects.push({ ref: "new" + j, held: [String(g + j)], reviewed: [] });
  // Identical vocabulary can mask different intent: leave some such cases unassignable in the labels.
  labels.push("g0", "g0", null, i % 5 ? "w0" : null);
  const terms = titleTerms(titles);
  const tasks = titles.map((_, j) => ({
    ref: String(j),
    terms: terms[j],
    neighbors: edges.filter((x) => x.includes(j)).map((x) => String(x.find((k) => k !== j))),
    destination: j < 6 ? "w" + j : undefined,
  }));
  return { input: { version: 1, draft: hash("h" + i), tasks, subjects }, labels, expectedGroups: [[String(g), String(g + 1)]] };
}
const data = Array.from({ length: 40 }, (_, i) => (process.argv.includes("--development") ? project(i) : heldOut(i + 780)));
const digest = hash(JSON.stringify(data));
if (!process.argv.includes("--development") && digest !== "dd86a4c55061c230effc523f618979833ff50ea2c10dc814f9fd912ac0a7cb29")
  throw Error("Frozen project set changed");
console.log("Dataset digest", digest);
function measure(threshold, margin, baseline = false) {
  const rows = data.flatMap(({ input, labels, expectedGroups }, i) => {
    checkInput(input);
    const result = validateDraft(input, rank(input, threshold, margin, baseline), baseline);
    const targets = new Map(
      result.groups.map((g) => [g.ref, "g" + expectedGroups.findIndex((ids) => g.tasks.length === ids.length && ids.every((id) => g.tasks.includes(id)))]),
    );
    return result.rows.map((row, j) => ({
      i,
      tie: hash(i + "-" + j),
      score: row.score,
      reason: row.reason,
      proposed: !!row.target,
      correct: (targets.get(row.target) ?? row.target) === labels[j],
      ambiguous: row.reason === "ambiguous",
    }));
  });
  const p = rows.filter((r) => r.proposed).sort((a, b) => b.score - a.score || a.tie.localeCompare(b.tie));
  return { rows, p };
}
const direct = measure(1, 1, true);
function summarize(name, { rows, p }) {
  const n = rows.length,
    k = p.length,
    correct = p.filter((r) => r.correct).length,
    amb = rows.filter((r) => r.ambiguous).length;
  const pct = (a, b) => (b < 30 ? null : +((a * 100) / b).toFixed(2));
  const matched = p.slice(0, direct.p.length);
  const intervals = {};
  // Project-level percentile bootstrap. Synthetic cases share structure. These intervals describe the fixture mix only.
  let seed = 513;
  const by = data.map((_, i) => {
    const hits = p.filter((r) => r.i === i);
    return [hits.length, hits.filter((r) => r.correct).length, rows.filter((r) => r.i === i && r.ambiguous).length, rows.filter((r) => r.i === i).length];
  });
  const draws = Array.from({ length: 1000 }, () => {
    let a = 0,
      b = 0,
      c = 0,
      total = 0;
    for (let j = 0; j < by.length; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const v = by[Math.floor((seed / 4294967296) * by.length)];
      a += v[0];
      b += v[1];
      c += v[2];
      total += v[3];
    }
    return [pct(b, a), pct(a, total), pct(c, total)];
  });
  for (const [j, label] of ["precision", "coverage", "ambiguity"].entries()) {
    const d = draws
      .map((v) => v[j])
      .filter((x) => x !== null)
      .sort((a, b) => a - b);
    intervals[label] = d.length === 1000 ? [d[24], d[974]] : null;
  }
  console.log(
    JSON.stringify({
      name,
      eligible: n,
      proposed: k,
      correct,
      wrong: k - correct,
      ambiguous: amb,
      insufficient: n - k - amb,
      accuracy: pct(correct, k),
      coverage: pct(k, n),
      ambiguity: pct(amb, n),
      correctCoverage: pct(correct, n),
      directProposals: p.filter((r) => r.reason === "direct").length,
      clusterProposals: p.filter((r) => r.reason === "cluster").length,
      errorsAtBaselineVolume: k < direct.p.length ? null : matched.filter((r) => !r.correct).length,
      ownerReviews: 0,
      ownerCorrectionRate: null,
      intervals,
    }),
  );
}
summarize("abstain", { rows: direct.rows.map((r) => ({ ...r })), p: [] });
summarize("direct + new groups", direct);
summarize("frozen local/1", measure(0.9, 0.2));
if (process.argv.includes("--development")) for (const t of [0.7, 0.8, 0.9, 0.95, 1]) for (const m of [0.1, 0.2]) summarize([t, m], measure(t, m));
