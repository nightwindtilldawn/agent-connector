// What the transcript shows, worked out from a conversation's items with plain
// Node (no Vite, no React): how calls pair with outputs, how activity groups,
// where file changes go, and what stays open while the agent works.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ConversationItem, TurnChanges } from "../web/src/api.ts";
import { nodesOf, type Node } from "../web/src/transcriptModel.ts";

let n = 0;
const user = (text: string, at?: number): ConversationItem => ({ id: `u${++n}`, role: "user", text, at });
const said = (text: string): ConversationItem => ({ id: `t${++n}`, role: "assistant", text });
const call = (name: string, input: object): ConversationItem => ({ id: `c${++n}`, role: "assistant", tool: { name, input: JSON.stringify(input) } });
const output = (text: string): ConversationItem => ({ id: `o${++n}`, role: "tool", text });
const edit = (file: string, from = "a", to = "b") => call("Edit", { file_path: file, old_string: from, new_string: to });

const kinds = (nodes: Node[]) => nodes.map((x) => x.kind);
const activity = (nodes: Node[]) => nodes.filter((x): x is Extract<Node, { kind: "activity" }> => x.kind === "activity");

test("calls logged before their outputs pair with them in order, in one activity group", () => {
  const a = call("Bash", { command: "npm test" });
  const b = call("Read", { file_path: "C:\\work\\App.tsx" });
  const nodes = nodesOf([user("go"), a, b, output("tests pass"), output("file text"), said("Done.")], false, "default");
  assert.deepEqual(kinds(nodes), ["user", "activity", "text"]);
  const [group] = activity(nodes);
  assert.deepEqual(
    group.steps.map((s) => [s.item.id, s.result?.text]),
    [
      [a.id, "tests pass"],
      [b.id, "file text"],
    ],
  );
  assert.equal(group.ongoing, false);
});

test("a result in several parts is one output, and a clear error marks the call failed", () => {
  const a = call("Bash", { command: "npm run build" });
  const nodes = nodesOf([user("go"), a, output("Error: build failed"), output("[image]")], false, "default");
  const [step] = activity(nodes)[0].steps;
  assert.equal(step.result?.text, "Error: build failed\n\n[image]");
  assert.equal(step.failed, true);
});

test("an output with no call waiting for it stands on its own", () => {
  assert.deepEqual(kinds(nodesOf([user("go"), output("stray")], false, "default")), ["user", "output"]);
});

test("an action a managed session allowed shows as that action, and Connector's notes stay apart from it", () => {
  // These sessions record an allowed action as a tool row without text (acp-session.ts, grok-acp.ts, muse-session.ts).
  const allowed = (name: string, input: string): ConversationItem => ({ id: `m${++n}`, role: "tool", tool: { name, input } });
  const read = allowed("Read", JSON.stringify({ path: "C:\\work\\package.json" }));
  for (const mode of ["default", "raw"] as const) {
    const nodes = nodesOf([user("go"), read, output("Declined. Only ordinary files can be read."), said("Done.")], false, mode);
    assert.deepEqual(kinds(nodes), ["user", "activity", "output", "text"]);
    const [step] = activity(nodes)[0].steps;
    assert.deepEqual([step.view.label, step.view.target, step.result, step.failed], ["Read", "package.json", undefined, false]);
  }
  // A note after such a row doesn't join an earlier call's output either.
  const before = call("Bash", { command: "npm test" });
  const mixed = nodesOf([user("go"), before, output("tests pass"), read, output("Declined.")], false, "default");
  assert.deepEqual(
    activity(mixed)[0].steps.map((s) => s.result?.text),
    ["tests pass", undefined],
  );
  assert.deepEqual(kinds(mixed), ["user", "activity", "output"]);
  // Rows a card allowed carry a summary instead of arguments.
  const cards = nodesOf([user("go"), allowed("Edit", "Edit notes.txt"), allowed("Command", "npm test")], false, "default");
  assert.deepEqual(kinds(cards), ["user", "activity"]);
});

test("raw logs show each call as its own group", () => {
  const items = [user("go"), call("Bash", { command: "a" }), call("Bash", { command: "b" }), output("1"), output("2")];
  assert.deepEqual(
    activity(nodesOf(items, false, "raw")).map((g) => g.steps.length),
    [1, 1],
  );
  assert.deepEqual(
    activity(nodesOf(items, false, "default")).map((g) => g.steps.length),
    [2],
  );
});

test("two or more edits in a turn end it with the files they changed, one row per file", () => {
  const items = [
    user("go", 1000),
    edit("C:\\work\\a.ts"),
    output("ok"),
    edit("C:\\Work\\A.ts", "b", "c"),
    output("ok"),
    edit("C:\\work\\b.ts"),
    output("ok"),
    said("Done."),
  ];
  const nodes = nodesOf(items, false, "default");
  assert.deepEqual(kinds(nodes), ["user", "activity", "text", "changes"]);
  const changes = nodes.at(-1) as Extract<Node, { kind: "changes" }>;
  assert.deepEqual(
    changes.files.map((f) => [f.path, f.steps.length]),
    [
      ["C:\\work\\a.ts", 2], // the same file, whatever its case
      ["C:\\work\\b.ts", 1],
    ],
  );
  assert.equal(changes.files[0].diffs[0].added, 1);
});

test("a lone edit is its own row, and raw logs show no file summary", () => {
  assert.ok(!kinds(nodesOf([user("go"), edit("C:\\work\\a.ts"), output("ok")], false, "default")).includes("changes"));
  const two = [user("go"), edit("C:\\work\\a.ts"), output("ok"), edit("C:\\work\\b.ts"), output("ok")];
  assert.ok(!kinds(nodesOf(two, false, "raw")).includes("changes"));
});

test("a measured turn replaces what its edit calls show, and goes with its own turn", () => {
  const measured: TurnChanges[] = [
    { turnAt: 10_000, endAt: 40_000, status: "complete", files: [{ path: "a.ts", status: "M", added: 3, removed: 1, binary: false, attributed: true }] },
    { turnAt: 60_000, endAt: 90_000, status: "complete", files: [] }, // measured, nothing changed: nothing shown
  ];
  const items = [
    user("first", 10_000),
    edit("C:\\work\\a.ts"),
    output("ok"),
    edit("C:\\work\\b.ts"),
    output("ok"),
    user("second", 60_000),
    edit("C:\\work\\c.ts"),
    output("ok"),
    edit("C:\\work\\d.ts"),
    output("ok"),
  ];
  const nodes = nodesOf(items, false, "default", measured);
  assert.deepEqual(kinds(nodes), ["user", "activity", "measured", "user", "activity"]);
  assert.equal((nodes[2] as Extract<Node, { kind: "measured" }>).turn, measured[0]);
});

test("a turn that wasn't measured falls back to its edit calls", () => {
  const measured: TurnChanges[] = [
    { turnAt: 10_000, endAt: 40_000, status: "complete", files: [{ path: "a.ts", status: "A", binary: false, attributed: true }] },
  ];
  const items = [
    user("measured", 10_000),
    edit("C:\\work\\a.ts"),
    output("ok"),
    user("not measured", 60_000),
    edit("C:\\work\\c.ts"),
    output("ok"),
    edit("C:\\work\\d.ts"),
    output("ok"),
  ];
  assert.deepEqual(kinds(nodesOf(items, false, "default", measured)), ["user", "activity", "measured", "user", "activity", "changes"]);
});

test("while the session works, the last group stays open and its unanswered call is pending", () => {
  const items = [user("go"), call("Bash", { command: "a" }), output("1"), call("Bash", { command: "b" })];
  const live = activity(nodesOf(items, true, "default"));
  assert.equal(live.at(-1)!.ongoing, true);
  assert.deepEqual(
    live.at(-1)!.steps.map((s) => s.pending),
    [false, true],
  );
  const done = activity(nodesOf(items, false, "default"));
  assert.equal(done.at(-1)!.ongoing, false);
  assert.ok(done.at(-1)!.steps.every((s) => !s.pending));
  // Text after the last group: nothing is going on in a group.
  assert.ok(activity(nodesOf([...items, output("2"), said("Done.")], true, "default")).every((g) => !g.ongoing));
});
