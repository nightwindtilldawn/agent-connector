import assert from "node:assert/strict";
import { test } from "node:test";
import { evidenceDigest, evidenceText, readEvidence, recordsPlace, referencePlace, references, related, type Evidence } from "../src/organize-evidence.ts";
import { placeOf } from "../src/session-place.ts";

const work = (...rows: Array<[string, string | null, number]>) => rows.map(([task, stream, at]) => ({ task, stream, at }));

test("records: one errand elsewhere moves nothing, a second one does, and it can go back the same way", () => {
  const first = work(["a1", "A", 1], ["a2", "A", 2]);
  assert.equal(recordsPlace(first, null)?.stream, "A");
  assert.equal(recordsPlace([...first, ...work(["b1", "B", 3])], "A")?.stream, "A");
  const there = [...first, ...work(["b1", "B", 3], ["b2", "B", 4])];
  assert.equal(recordsPlace(there, "A")?.stream, "B");
  assert.equal(recordsPlace([...there, ...work(["a3", "A", 5])], "B")?.stream, "B");
  assert.equal(recordsPlace([...there, ...work(["a3", "A", 5], ["a4", "A", 6])], "B")?.stream, "A");
});

test("records: as many in two keeps the place it has, else the newest; a task in no workstream says nothing", () => {
  const two = work(["a", "A", 1], ["b", "B", 2]);
  assert.equal(recordsPlace(two, "A")?.stream, "A");
  assert.equal(recordsPlace(two, null)?.stream, "B");
  assert.equal(recordsPlace(two, "C")?.stream, "B");
  assert.equal(recordsPlace(work(["x", null, 9]), "A"), null);
  // Claimed twice, it is still one task.
  assert.deepEqual(recordsPlace(work(["a", "A", 1], ["b", "B", 2], ["b", "B", 3]), "A"), { stream: "A", newest: 1, tasks: ["a"] });
});

test("references are pull requests and issues, and place only where one workstream cites them", () => {
  assert.deepEqual(references("Fix #280 and PR 12", "see https://github.com/x/y/pull/7", "step #2, color #a1b2c3, id&#38;"), ["#280", "#12", "#7"]);
  assert.deepEqual(references(null, undefined, ""), []);
  const cited = new Map([
    ["#280", new Set(["A"])],
    ["#300", new Set(["A", "B"])],
  ]);
  assert.deepEqual(referencePlace(["#280", "#999"], cited), { stream: "A", refs: ["#280"] });
  assert.equal(referencePlace(["#300"], cited), null);
  assert.equal(referencePlace(["#280", "#300"], cited), null);
  assert.equal(referencePlace([], cited), null);
});

test("the digest changes with what a session is for, not with the order or the time it was read", () => {
  const base: Evidence = { name: "n", worked: work(["a", "A", 1], ["b", "B", 2]), reviewed: [], refs: ["#12", "#13"], purpose: null, beside: null };
  const same = { ...base, worked: work(["b", "B", 9], ["a", "A", 8], ["a", "A", 7]), refs: ["#13", "#12", "#12"] };
  assert.equal(evidenceDigest(base), evidenceDigest(same));
  // What a place keeps can be read again: the same evidence, but for when each task began.
  assert.equal(evidenceText(readEvidence(evidenceText(base))), evidenceText(base));
  for (const change of [
    { name: "m" },
    { worked: work(["a", "A", 1]) },
    { worked: work(["a", "B", 1], ["b", "B", 2]) },
    { reviewed: [{ task: "c", stream: "C" }] },
    { refs: [] },
    { purpose: "p" },
    { beside: "A" },
  ] satisfies Array<Partial<Evidence>>)
    assert.notEqual(evidenceDigest({ ...base, ...change }), evidenceDigest(base), JSON.stringify(change));
});

test("related: the same name but for case, shared words, a shared pull request, or work done there; nothing else", () => {
  const streams = [
    { id: "billing", name: "Billing ledger", purpose: "What each provider charges", refs: new Set(["#232"]) },
    { id: "ui", name: "Team page redesign", purpose: "One conversation for the team", refs: new Set<string>() },
    { id: "docs", name: "Docs", purpose: "", refs: new Set<string>() },
  ];
  const ask = (name: string, purpose = "", refs: string[] = [], worked = new Map<string, number>()) =>
    related({ name, purpose, refs }, streams, worked).map((r) => r.id);
  assert.deepEqual(ask("  BILLING   ledger "), ["billing"]);
  assert.equal(related({ name: "billing LEDGER", purpose: "", refs: [] }, streams, new Map())[0].sameName, true);
  assert.deepEqual(ask("Ledger import"), ["billing"]);
  assert.deepEqual(ask("Redesign the Team page"), ["ui"]);
  assert.deepEqual(ask("Usage totals", "Show what every provider charges"), ["billing"]);
  assert.deepEqual(ask("Something else", "", ["#232"]), ["billing"]);
  assert.deepEqual(ask("Something else", "", [], new Map([["docs", 1]])), ["docs"]);
  assert.deepEqual(ask("Antigravity support", "Add the Antigravity agent"), []);
});

test("the order of places is the Workbench's: owner, checkout, live work, automatic, folder, records", () => {
  const all = { choice: { kind: "workstream", workstream: "O" } as const, match: "M", work: ["W"], automatic: "S", home: "P", recorded: ["R"] };
  assert.deepEqual(placeOf(all), { source: "choice", stream: "O" });
  assert.deepEqual(placeOf({ ...all, choice: { kind: "unassigned" } }), { source: "choice", stream: "" });
  assert.deepEqual(placeOf({ ...all, choice: { kind: "general", project: "G" } }), { source: "choice", project: "G" });
  const { choice: _choice, ...rest } = all;
  assert.deepEqual(placeOf(rest), { source: "match", stream: "M" });
  assert.deepEqual(placeOf({ ...rest, match: undefined }), { source: "work", stream: "W" });
  assert.deepEqual(placeOf({ ...rest, match: undefined, work: ["W", "X"] }), { source: "automatic", stream: "S" });
  // A task in no workstream doesn't take a session out of its automatic place.
  assert.deepEqual(placeOf({ work: [null], unplaced: "plan", automatic: "S", recorded: [] }), { source: "automatic", stream: "S" });
  assert.deepEqual(placeOf({ work: [null], unplaced: "plan", home: "P", recorded: [] }), { source: "work", stream: "plan" });
  assert.deepEqual(placeOf({ work: [null], home: "P", recorded: [] }), { source: "folder", project: "P" });
  assert.deepEqual(placeOf({ work: [], home: "P", recorded: ["R"] }), { source: "folder", project: "P" });
  assert.deepEqual(placeOf({ work: [], recorded: ["R", "R"] }), { source: "records", project: "R" });
  assert.deepEqual(placeOf({ work: [], recorded: ["R", "Q"] }), { source: "none" });
});
