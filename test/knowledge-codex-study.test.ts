import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { runStudyReceiver, studyFailureSnapshot } from "../experiments/codex-qualification/study-receiver.mjs";
import { checkStudyTools, createStudyLookup, studyExpectedAnswer, studyTools, studyToolsDigest } from "../experiments/codex-qualification/study-tools.ts";
import { studyWire } from "../experiments/codex-qualification/study-wire.ts";
import { lookupChallenges, verifyLookupCopies } from "../experiments/shared-memory-p0/codex-lookup.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { type Arm, trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const row = (body: string) => ({
  visible: true,
  observedAt: 7,
  source: randomUUID(),
  revision: randomUUID(),
  digest: createHash("sha256").update(body).digest("hex"),
  body,
});

function fixture(arm: Arm = "D", empty = false) {
  const current = row("Generated task 每周 forty.");
  const previous = { ...row("Generated task 每周 sixty."), source: current.source };
  const task = { at: 8 };
  const sources = { rows: empty ? [] : [{ ...current, predecessor: previous.revision }, previous, row("Other")], links: [] };
  const assignment = {
    arm,
    unit: randomUUID(),
    enrollment: randomUUID(),
    task,
    taskRevision: "1",
    objective: "Generated task",
    sources,
    nominations: empty ? [] : [current.revision],
  };
  const frame =
    arm === "A"
      ? null
      : assemble(sources, task, {
          unit: assignment.unit,
          enrollment: assignment.enrollment,
          taskRevision: assignment.taskRevision,
          query: assignment.objective,
          selector: "fts5-bm25-v1",
          delivery: "push",
          budget: 2048,
          ...(arm === "H" ? { nominations: assignment.nominations } : {}),
        }).text;
  return { ...assignment, frame };
}

test("three isolated generated lookup projections return history, deny mixed keys and match the retained projection", () => {
  const { sources, task } = fixture();
  const excluded = { ...row("not a receiver revision"), visible: false };
  const challenge = { sources, task, excluded };
  const { commitment, requests } = lookupChallenges(challenge);
  const copies = (["A", "H", "D"] as const).map((arm) => {
    const { lookup, catalogue, annotations } = createStudyLookup(sources);
    return { arm, phase: "before-packet" as const, catalogue, annotations, log: requests.map((request) => ({ request, reply: lookup(request) })) };
  });
  assert.equal(verifyLookupCopies(challenge, commitment, copies).lookupDigest, trialDigest(sources));
  assert(!JSON.stringify(copies).includes(excluded.body));
  assert.throws(() => createStudyLookup({ rows: [...sources.rows, excluded] }));
  assert.throws(() => createStudyLookup({ rows: [sources.rows[0]] }));
  const augmented = { ...sources.rows[1], hidden: excluded.body };
  assert.throws(() => createStudyLookup({ rows: [augmented] }));
  assert.throws(() =>
    createStudyLookup({
      ...sources,
      links: [{ visible: false, id: "x", basis: [], left: { revision: "a", claim: "b" }, right: { revision: "c", claim: "d" } }],
    }),
  );
  const view = createStudyLookup(sources);
  const key = view.catalogue[0];
  for (const request of [null, {}, { ...key, extra: 1 }, Object.create(key)]) assert.deepEqual(view.lookup(request), { found: false });
  const found = view.lookup(key);
  assert(found.found);
  found.row.visible = false;
  sources.rows[0].body = "changed";
  assert(view.lookup(key).found);
  assert.throws(() => createStudyLookup(sources));
});

test("scripts demand the complete reviewed tool inventory, including the question namespace", () => {
  const tools = studyTools();
  const wire = tools.map(({ name, description, inputSchema }) => ({ type: "function", name, description, parameters: inputSchema, strict: false }));
  assert.match(studyToolsDigest, /^[0-9a-f]{64}$/);
  assert.throws(() => checkStudyTools([{}, ...wire]), /model-tools/);
  assert.throws(() => checkStudyTools([{}, ...wire.toReversed()]), /study tools/);
  assert.throws(() => checkStudyTools([{}, ...wire, {}]), /study tools/);
  tools[1].inputSchema.required?.push("extra");
  assert.notDeepEqual(studyTools(), tools);
});

function history(arm: Arm = "D", empty = false) {
  const assignment = fixture(arm, empty);
  const wire = studyWire(assignment);
  const message = (role: string, ...texts: string[]) => ({
    type: "message",
    id: randomUUID(),
    role,
    content: texts.map((text) => ({ type: "input_text", text })),
  });
  const items: Parameters<typeof wire.respond>[0] = [
    message("developer", "startup"),
    message("developer", "skills", "settings"),
    message("user", "environment"),
    message("user", ...wire.input.map((i) => i.text)),
  ];
  const advance = () => {
    const call = wire.respond(items);
    if (call.type !== "function_call") throw Error("missing call");
    const { text } = wire.reply(call.call_id!, call.name!, JSON.parse(call.arguments!));
    items.push(call, { type: "function_call_output", id: randomUUID(), call_id: call.call_id, output: text });
    return JSON.parse(text);
  };
  return { assignment, wire, items, advance };
}

test("scripted A/H/D exercise catalogue, full revision, explicit denial and exact generated answer with and without evidence", () => {
  for (const arm of ["A", "H", "D"] as const)
    for (const empty of [false, true]) {
      const { assignment, wire, items, advance } = history(arm, empty);
      assert.equal(wire.lookupDigest, trialDigest(assignment.sources));
      assert.equal(items.at(-1)?.content?.length, arm === "A" ? 1 : 2);
      assert.throws(() => wire.input, /access denied/);
      assert.equal(advance().catalogue.length, assignment.sources.rows.length);
      if (!empty) assert.deepEqual(advance(), { found: true, row: assignment.sources.rows[0] });
      assert.deepEqual(advance(), { found: false });
      const answer = studyExpectedAnswer(assignment.sources);
      assert.equal(wire.respond(items).content?.[0].text, answer);
      assert.throws(() => wire.finish("incorrect"));
      assert.deepEqual(wire.finish(answer), { answer, modelRequests: empty ? 3 : 4 });
      assert.throws(() => wire.respond(items));
    }
});

test("reject changed input, stale source, altered call, equal-length output substitution or reordered continuation", () => {
  const d = fixture();
  assert.throws(() => studyWire({ ...d, frame: d.frame!.replace("forty", "sixty") }));
  assert.throws(() => studyWire({ ...d, arm: "A" }));
  assert.throws(() => studyWire({ ...d, task: { at: 7 } }));
  assert.throws(() => studyWire({ ...d, enrollment: randomUUID() }));
  assert.throws(() => studyWire({ ...d, unit: randomUUID() }));
  const { wire, items, advance } = history();
  advance();
  advance();
  const bad = structuredClone(items);
  bad[3].content![0].text = bad[3].content![0].text!.replace("forty", "sixty");
  assert.throws(() => wire.respond(bad));
  assert.throws(() => wire.respond(items.slice(1)));
  assert.throws(() => wire.respond([...items.slice(0, 4), ...items.slice(5)]));
  assert.throws(() => wire.respond([...items.slice(0, 6), items[7], items[6]]));
  for (const change of [{ name: "other" }, { namespace: "message_user" }, { call_id: "different" }, { arguments: "{}" }]) {
    const changed = structuredClone(items);
    Object.assign(changed[6], change);
    assert.throws(() => wire.respond(changed));
  }
  items[7].output = String(items[7].output).replace("forty", "sixty");
  assert.throws(() => wire.respond(items));
});

test("only the exact startup and user prefix can precede each call, including the final continuation", () => {
  for (const arm of ["A", "H", "D"] as const) {
    const { wire, items, advance } = history(arm);
    const extras = ["user", "assistant", "developer"].map((role) => ({
      type: "message",
      id: randomUUID(),
      role,
      content: [{ type: "input_text", text: "unexpected" }],
    }));
    for (const extra of extras) {
      assert.throws(() => wire.respond([extra, ...items]));
      assert.throws(() => wire.respond([...items, extra]));
    }
    assert.throws(() => wire.respond([items[1], items[0], ...items.slice(2)]));
    advance();
    advance();
    advance();
    for (const extra of extras) for (let index = 0; index <= items.length; index++) assert.throws(() => wire.respond(items.toSpliced(index, 0, extra)));
    for (const index of [0, 1, 2, 3]) {
      const altered = structuredClone(items);
      altered[index].content![0].text += " extra";
      assert.throws(() => wire.respond(altered));
    }
    assert.equal(wire.respond(items).type, "message");
  }
});

test("host does not respond outside the current scripted step or disclose another requested source", () => {
  const { wire, items } = history();
  assert.throws(() => wire.reply("call_1", "study_catalogue", {}));
  wire.respond(items);
  assert.throws(() => wire.respond(items));
  assert.throws(() => wire.reply("call_1", "study_catalogue", { other: true }));
  assert.throws(() => wire.reply("wrong", "study_catalogue", {}));
  assert.throws(() => wire.reply("call_1", "study_lookup", {}));
  wire.reply("call_1", "study_catalogue", {});
  assert.throws(() => wire.reply("call_1", "study_catalogue", {}));
});

test("pre-cancelled or invalid dispatches terminate before client, endpoint or credentials are needed", async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(runStudyReceiver({ signal }), (error: unknown) => {
    const partial = studyFailureSnapshot(error);
    assert(partial && Object.isFrozen(partial));
    const { dispatchAtMs, observedAtMs, ...rest } = partial;
    assert(observedAtMs >= dispatchAtMs);
    assert.deepEqual(rest, { launched: false, received: false, calls: 0, responses: 0, scriptedTokens: 0, nativeTokens: null, turnCompleted: false });
    return true;
  });
  await assert.rejects(runStudyReceiver({ signal: undefined, startedAt: -1 }), { phase: "generated-study", reason: "dispatch" });
});
