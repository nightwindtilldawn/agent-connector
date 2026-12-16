import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actionExamples } from "../experiments/shared-memory-p0/codex-action-cases.ts";
import { actionPanel, freezeActionPractice, openActionSlot } from "../experiments/shared-memory-p0/codex-action-controller.ts";
import { parsePracticeArgs } from "../experiments/shared-memory-p0/codex-action-exercise.ts";
import { openActionLookup, proveActionLookup } from "../experiments/shared-memory-p0/codex-action-lookup.ts";
import { assessCodexReadiness } from "../experiments/shared-memory-p0/codex-readiness.ts";
import { prepareExecution } from "../experiments/shared-memory-p0/codex-execution.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const source = trialDigest("controller-harness");
const seed = trialDigest("predeclared");
const panel = actionPanel(source);
const batch = freezeActionPractice(source, panel.digest, seed);

test("practice binds the screened panel before the draw and refuses drift or endpoint and study switches", () => {
  assert.throws(() => freezeActionPractice(trialDigest("new"), panel.digest, seed));
  assert.throws(() => freezeActionPractice(source, panel.digest, "new"));
  assert.throws(() => freezeActionPractice(source, seed, seed));
  assert.equal(batch.plan.schedule.length, 36);
  assert.equal(batch.plan.options.feeMicrosLimit, 0);
  assert.equal(parsePracticeArgs(["--generated", "private"]).mode, "--generated");
  assert.equal(parsePracticeArgs(["--replay", "private", seed]).root, seed);
  for (const args of [
    ["--generated", "private", "--subscription"],
    ["--replay", "private"],
    ["--run", "private"],
    ["--paid", "private"],
    ["--generated", "--input"],
  ]) {
    assert.throws(() => parsePracticeArgs(args));
  }
});

test("structured examples can never establish holdout readiness or genuine authorization", () => {
  const execution = prepareExecution(batch.input);
  const target = { recipient: "chatgpt-subscription", role: "full-lookup-and-push", surface: "message_user" } as const;
  const { blockers } = assessCodexReadiness(batch.input, { plan: batch.plan.digest, execution: execution.digest }, target);
  const codes = new Set(blockers.map((b) => b.code));
  for (const code of [
    "public-practice",
    "subscription-build",
    "subscription-surface",
    "study-meter",
    "study-delivery-adapter",
    "pre-execution-zero-spend",
    "owner-run-approval",
  ] as const)
    assert.ok(codes.has(code));
  assert.ok(!codes.has("invalid-input"));
});

test("an expired assignment or revoked projection never becomes current again", () => {
  const frozen = structuredClone(batch);
  let at = 0;
  const issued = { unit: randomUUID(), enrollment: randomUUID(), dispatchAtMs: 0 };
  const slot = openActionSlot(frozen, 0, issued, new AbortController().signal, () => at);
  at = 60_000;
  assert.throws(slot.request.catalogue);
  at = 1;
  assert.throws(slot.request.catalogue);
  const current = openActionSlot(frozen, 1, { ...issued, unit: randomUUID(), enrollment: randomUUID() }, new AbortController().signal, () => at);
  const row = frozen.panel.cases.find((c) => c.entry.id === frozen.plan.schedule[1].caseId)!.entry.sources.rows[0];
  row.visible = false;
  assert.throws(current.request.catalogue);
  row.visible = true;
  assert.throws(current.request.catalogue);
});

test("separate arms have the same task and projected full lookup including corrected history, without the private panel", () => {
  for (const { entry, excluded } of panel.cases) {
    const requests = batch.plan.schedule.flatMap((slot, i) => {
      if (slot.caseId !== entry.id) return [];
      const controller = new AbortController();
      const { request, close } = openActionSlot(batch, i, { unit: randomUUID(), enrollment: randomUUID(), dispatchAtMs: 0 }, controller.signal, () => 1);
      const result = request.catalogue();
      assert.equal(request.frame === null, slot.arm === "A");
      assert.ok(Buffer.byteLength(request.frame ?? "") <= 2048);
      assert.equal(result.catalogue.length, entry.sources.rows.length);
      for (const [j, k] of result.catalogue.slice(0, 1).entries()) assert.deepEqual(request.read(k), { found: true, row: entry.sources.rows[j] });
      assert.deepEqual(request.read({ source: excluded.source, revision: excluded.revision, digest: excluded.digest }), { found: false });
      const exposed = JSON.stringify([request.prompt, request.frame, result]);
      for (const hidden of [entry.id, entry.rubricDigest, excluded.source, excluded.body, seed, slot.blindId]) assert.ok(!exposed.includes(hidden));
      controller.abort();
      assert.throws(request.catalogue);
      close();
      return [trialDigest([request.prompt, request.script, result])];
    });
    assert.equal(requests.length, 3);
    assert.equal(new Set(requests).size, 1);
  }
});

test("lookup challenges reject foreign fields and invalid temporal or annotation provenance before release", () => {
  const { entry, excluded } = actionExamples()[8];
  const { task, sources } = entry;
  const fixture = { task, sources, excluded };
  const projection = proveActionLookup(fixture);
  assert.equal(projection.arms, 3);
  assert.equal(projection.lookupDigest, trialDigest(sources));
  assert.ok(projection.denialsPerArm > 12);
  const view = openActionLookup(fixture);
  const [key] = view.catalogue().catalogue;
  for (const request of [null, [], {}, { revision: key.revision }, { ...key, extra: "private" }, { ...key, source: randomUUID() }]) {
    assert.deepEqual(view.read(request), { found: false });
  }
  for (const patch of [
    { visible: false },
    { observedAt: task.at },
    { digest: trialDigest(null) },
    { predecessor: randomUUID() },
    { annotations: "private" },
    { claims: [{ ...sources.rows[0].claims![0], hidden: "private" }] },
    { claims: [{ ...sources.rows[0].claims![0], required: [[0, 9999]] }] },
  ]) {
    assert.throws(() => openActionLookup({ ...fixture, sources: { rows: [Object.assign({}, sources.rows[0], patch)] } as typeof sources }));
  }
  assert.throws(() =>
    openActionLookup({
      ...fixture,
      sources: {
        ...sources,
        links: [
          {
            id: "a",
            visible: true,
            basis: [excluded.revision],
            left: { revision: key.revision, claim: "v0" },
            right: { revision: sources.rows[1].revision, claim: "v1" },
          },
        ],
      },
    }),
  );
  const original = structuredClone(sources.rows[0]);
  sources.rows[0].body = "changed";
  assert.deepEqual(view.read(key), { found: true, row: original });
  view.close();
  assert.throws(() => view.read(key));
  assert.throws(view.catalogue);
});
