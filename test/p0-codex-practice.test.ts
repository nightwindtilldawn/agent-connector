import assert from "node:assert/strict";
import { test } from "node:test";
import { practiceStudy } from "../experiments/shared-memory-p0/codex-practice.ts";
import { prepareCodexTrial, type CodexStudy } from "../experiments/shared-memory-p0/codex-trial.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const runtime = {
  version: "fixture",
  executableDigest: trialDigest("binary"),
  model: "script",
  reasoning: "none",
  toolsDigest: trialDigest("tools"),
  codeDigest: trialDigest("code"),
  settingsDigest: trialDigest("settings"),
};
const seed = "public-practice";
const { input, required, rubrics } = practiceStudy(runtime, seed);
const plan = prepareCodexTrial(input);

function pack(c: CodexStudy["cases"][number], arm: "H" | "D") {
  return assemble(c.sources, c.task, {
    unit: "00000000-0000-4000-8000-000000000001",
    enrollment: "00000000-0000-4000-8000-000000000002",
    selector: "fts5-bm25-v1",
    taskRevision: c.taskRevision,
    delivery: "push",
    query: c.objective,
    budget: plan.packetBytes,
    ...(arm === "H" ? { nominations: c.nominations } : {}),
  });
}

test("the fixed public rehearsal is reproducible and each rubric and projection is independently bound", () => {
  const next = practiceStudy(runtime, seed);
  assert.deepEqual(next, { input, required, rubrics });
  assert.notEqual(next.input.runtime, runtime);
  assert.equal(plan.schedule.length, 36);
  assert.equal(input.cases.length, 12);
  assert.equal(input.cases.filter((c) => !c.sources.rows.length).length, 1);
  assert.equal(input.cases.filter((c) => c.kind === "missing").length, 2);
  assert.equal(new Set(input.cases.map((c) => c.objective)).size, 12);
  assert.equal(new Set(rubrics.map((r) => r.rubricDigest)).size, 12);
  const revisions = input.cases.flatMap((c) => c.sources.rows.map((r) => r.revision));
  assert.equal(new Set(revisions).size, revisions.length);
  assert.ok(input.tokenLimit >= 60 && input.toolLimit >= 3);
  assert.equal(plan.options.feeMicrosLimit, 0);
  for (const c of input.cases) {
    assert.equal(c.workspaceSnapshotDigest, trialDigest([]));
    assert.equal(trialDigest(rubrics.find((r) => r.rubricDigest === c.rubricDigest)!.text), c.rubricDigest);
    assert.equal(c.useful, c.kind !== "missing");
    assert.equal(c.useful, required[c.id].length > 0);
    assert.ok(c.sources.rows.every((r) => r.visible && r.observedAt < c.task.at));
    assert.deepEqual(
      c.sources.rows.map((r) => r.observedAt),
      c.sources.rows.map((r) => r.observedAt).sort((a, b) => b - a),
    );
  }
  const shuffled = practiceStudy(runtime, seed + "-other");
  assert.deepEqual(shuffled.input.cases, input.cases);
  assert.notEqual(prepareCodexTrial(shuffled.input).digest, plan.digest);
});

test("both packet policies cover all ten useful practice cases and keep irrelevant deliveries separate", () => {
  for (const arm of ["H", "D"] as const) {
    let covered = 0,
      empty = 0;
    for (const c of input.cases) {
      const { packet, bytes, text } = pack(c, arm);
      assert.equal(bytes, Buffer.byteLength(text));
      assert.ok(bytes <= 2048);
      if (!packet.entries.length) empty++;
      const matched =
        required[c.id].length > 0 &&
        required[c.id].every((id) => {
          const entry = packet.entries.find((e) => e.revision === id);
          const row = c.sources.rows.find((r) => r.revision === id)!;
          return entry && !entry.truncated && entry.quote === row.body && entry.source === row.source && entry.digest === row.digest;
        });
      if (matched) covered++;
      assert.equal(matched, c.useful, c.id);
      if (c.id === "clover") assert.equal(packet.entries.length, arm === "H" ? 0 : 1);
      if (c.id === "harbor") assert.ok(packet.entries.some((e) => e.quote.includes("仅在桌面版") && e.quote.includes("网页版仍保留原格式")));
    }
    assert.equal(covered, 10);
    assert.equal(empty, arm === "H" ? 2 : 1);
  }
});

test("public examples retain explicit dissent, scope differences and corrected revision history", () => {
  const example = (id: string) => input.cases.find((c) => c.id === id)!;
  const mosaic = example("mosaic"),
    cedar = example("cedar"),
    kiln = example("kiln");
  assert.equal(mosaic.nominations.length, 1);
  assert.equal(mosaic.sources.links?.length, 1);
  assert.equal(kiln.sources.rows[0].predecessor, kiln.sources.rows[2].revision);
  assert.equal(kiln.sources.rows[0].source, kiln.sources.rows[2].source);
  for (const arm of ["H", "D"] as const) {
    const dispute = pack(mosaic, arm).packet;
    assert.equal(dispute.entries.length, 2);
    assert.deepEqual(dispute.unresolved, [["c0", "c1"]]);
    assert.ok(dispute.caution);
    const scoped = pack(cedar, arm).packet;
    assert.equal(scoped.entries.length, 1);
    assert.equal(scoped.unresolved.length, 0);
    assert.equal(scoped.entries[0].revision, cedar.sources.rows[1].revision);
    const corrected = pack(kiln, arm).packet;
    assert.ok(!corrected.entries.some((e) => e.revision === kiln.sources.rows[2].revision));
  }
});
