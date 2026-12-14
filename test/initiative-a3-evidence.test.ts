import assert from "node:assert/strict";
import test from "node:test";
import { CellGuard, a3Evidence, a3Pair, a3Schedule, schema, workloadSample, type Assignment } from "../experiments/initiative-qualification/a3.ts";
import { pairedStatistics, schedule, statistics } from "../experiments/initiative-qualification/check.ts";

const handle = (id: number) => Buffer.alloc(32, id).toString("base64url");
function payload(body: unknown, length = 256) {
  const json = JSON.stringify(body);
  return Buffer.from(json + " ".repeat(length - Buffer.byteLength(json))).toString("base64");
}
type Arm = Parameters<typeof a3Pair>[1];
type Call = Arm["samples"][number];
function sample(body: string, args: Call["args"], caller: Call["caller"] = "a"): Call {
  return { caller, args, key: "same-key", status: 200, payload: body, latencyMs: 1002, processingMs: 4, missedDeadline: false };
}
function fixture(a: Assignment, hidden: boolean): Arm {
  let n = hidden ? 32 : 1;
  const next = () => handle(n++);
  const join = a.matrix === "join";
  const calls: Call[] = [];
  function discover(caller: Call["caller"]) {
    const discovery = next(),
      candidate = next();
    calls.push(
      sample(
        payload({ code: join ? "MATCHED_" : "NO_MATCH", discovery, candidates: join ? [{ candidate, name: "Database", reason: "exact" }] : [] }, 8192),
        { label: "Database" },
        caller,
      ),
    );
    return join ? { discovery, candidate } : { discovery };
  }
  const send = (op: Call["args"], caller: Call["caller"]) => sample(payload({ code: "RECEIVED", receipt: next() }), op, caller);
  const first = discover("a");
  const second = a.operation === "second";
  if (a.operation !== "discovery") calls.push(send(first, "a"));
  if (a.operation === "replay") calls.push(structuredClone(calls[1]));
  if (second) {
    const other = discover("b");
    calls.push(send(other, "b"));
  }
  calls.at(-1)!.latencyMs = hidden ? 1003 : 1002;
  discover(second ? "b" : "a");
  const reservedConflict = hidden && a.difference === "reservation" && !join && a.operation !== "discovery";
  const outcome = a.operation === "discovery" ? "none" : reservedConflict ? "pending" : hidden ? "withheld" : join ? "joined" : "pending";
  return { samples: calls, outcome, reservedConflict };
}
const all = Array.from(a3Schedule());
function assignment(matrix: Assignment["matrix"], operation: Assignment["operation"], difference: Assignment["difference"] = "reservation") {
  return all.find((a) => a.matrix === matrix && a.operation === operation && a.difference === difference)!;
}
test("two matrices use the frozen schedule and retain all 24 cells with private outcome checks", () => {
  assert.equal(all.length, 24000);
  const a5 = Array.from(schedule());
  for (const [i, row] of all.entries()) {
    assert.deepEqual(row, { schema, matrix: i < 12000 ? "join" : "propose", ...a5[i % 12000] });
    if (row.index !== 1) continue;
    const a = fixture(row, false),
      b = fixture(row, true);
    assert.deepEqual(a3Pair(row, a, b), [1002, 1003]);
    b.outcome = b.outcome === "none" ? "joined" : "none";
    assert.throws(() => a3Pair(row, a, b), /private effect/);
  }
});
test("the cell guard independently rejects gaps, mixed cells, repeats, incomplete and extra cells", () => {
  const guard = new CellGuard();
  assert.throws(() => guard.finish(), /Incomplete/);
  guard.accept(all[0]);
  assert.throws(() => guard.accept(all[2]), /Noncontiguous/);
  for (const changed of [all[1001], all[4001], all[12001]]) assert.throws(() => guard.accept(changed), /Mixed/);
  for (const row of all.slice(1, 1000)) guard.accept(row);
  assert.throws(() => guard.accept(all[0]), /Duplicate/);
  assert.throws(() => guard.finish(), /Incomplete/);
  for (const row of all.slice(1000, -1)) guard.accept(row);
  assert.throws(() => guard.finish(), /Incomplete/);
  guard.accept(all.at(-1)!);
  assert.doesNotThrow(() => guard.finish());
  assert.throws(() => guard.accept(all[0]), /Extra/);
});
test("proposal reservation must remain pending and show a private conflict", () => {
  const row = assignment("propose", "submission");
  const a = fixture(row, false),
    b = fixture(row, true);
  assert.equal(b.outcome, "pending");
  b.reservedConflict = false;
  assert.throws(() => a3Pair(row, a, b));
  b.reservedConflict = true;
  b.outcome = "withheld";
  assert.throws(() => a3Pair(row, a, b));
});
test("correlated input, output and timing errors are rejected even on identical arms", () => {
  const row = assignment("join", "replay");
  for (const corrupt of [
    (s: Call[]) => {
      s[1].args.discovery = handle(100);
    },
    (s: Call[]) => {
      s[1].args.candidate = s[1].args.discovery;
    },
    (s: Call[]) => {
      s[2].key = "changed";
    },
    (s: Call[]) => {
      s[2].payload = payload({ code: "RECEIVED", receipt: handle(100) });
    },
    (s: Call[]) => {
      s[2].payload = payload({ code: "CONFLICT", receipt: handle(100) });
    },
    (s: Call[]) => {
      s[1].payload = payload({ code: "REFUSED_", receipt: handle(100) });
    },
    (s: Call[]) => {
      s[0].payload = payload({ code: "NO_MATCH", discovery: handle(120), candidates: [] }, 8192);
    },
    (s: Call[]) => {
      s[3].payload = s[0].payload;
    },
    (s: Call[]) => {
      s[3].args.label = "Another";
    },
    (s: Call[]) => {
      s[2].status = 401;
    },
    (s: Call[]) => {
      s[2].latencyMs = 999.99;
    },
    (s: Call[]) => {
      s[2].processingMs = 1000;
    },
    (s: Call[]) => {
      s[2].missedDeadline = true;
    },
    (s: Call[]) => {
      s.pop();
    },
  ]) {
    const a = fixture(row, false),
      b = fixture(row, true);
    corrupt(a.samples);
    corrupt(b.samples);
    assert.throws(() => a3Pair(row, a, b));
  }
});
test("second caller must use its own fresh references, same key and a different receipt", () => {
  const row = assignment("join", "second");
  const a = fixture(row, false);
  for (const corrupt of [
    (s: Call[]) => {
      s[3].caller = "a";
    },
    (s: Call[]) => {
      s[3].key = "other";
    },
    (s: Call[]) => {
      s[3].args = s[1].args;
    },
    (s: Call[]) => {
      s[3].args.candidate = s[1].args.candidate;
    },
    (s: Call[]) => {
      s[3].payload = s[1].payload;
    },
    (s: Call[]) => {
      s[4].caller = "a";
    },
    (s: Call[]) => {
      s[0].key = "changed";
    },
  ]) {
    const b = fixture(row, true);
    corrupt(b.samples);
    assert.throws(() => a3Pair(row, a, b));
  }
});
test("A3 treats 24 cells as one family and preserves A5 critical value", () => {
  const pairs = Array.from({ length: 1000 }, (_, i) => [1000, i < 500 ? 1000 : 1002] as const);
  const a3 = pairedStatistics(pairs, 24),
    a5 = statistics(pairs);
  // This fixture has mean 1 and standard error 1/sqrt(999). Independently
  // integrate the unnormalized Student density by Simpson's rule. The
  // normalizer cancels and mass beyond 16 is negligible at this precision.
  const critical = (a3.upper - 1) * Math.sqrt(999);
  function integrate(from: number) {
    const n = 16384;
    const step = (16 - from) / n;
    const density = (t: number) => Math.exp(-500 * Math.log1p((t * t) / 999));
    let sum = density(from) + density(16);
    for (let i = 1; i < n; i++) sum += (i % 2 === 0 ? 2 : 4) * density(from + i * step);
    return (step * sum) / 3;
  }
  const tail = integrate(critical) / (2 * integrate(0));
  assert.ok(Math.abs(tail - 0.05 / 24) < 1e-12);
  assert.ok(Math.abs(a5.upper - 1 - 2.643522759642 / Math.sqrt(999)) < 1e-12);
  assert.ok(a3.upper > a5.upper);
  assert.equal(
    pairedStatistics(
      pairs.map(() => [1000, 1005]),
      24,
    ).withinBounds,
    false,
  );
});
const proposal = fixture(assignment("propose", "submission"), false).samples[1];
const [lookup, join] = fixture(assignment("join", "submission"), false).samples;
function workload(verb: Parameters<typeof workloadSample>[0], index: number) {
  const original = index <= 1250 ? proposal : join;
  return {
    schema,
    workload: "maximum",
    verb,
    index,
    sample: verb === "discovery" ? lookup : verb === "propose" ? proposal : verb === "join" ? join : original,
    ...(verb === "replay" ? { original } : {}),
  };
}
test("workload split is exactly half of each authenticated replay", () => {
  for (const index of [1, 1250, 1251, 2500]) {
    const row = workload("replay", index);
    assert.equal(workloadSample("replay", index, row), 4);
    const wrong = index <= 1250 ? join : proposal;
    assert.throws(() => workloadSample("replay", index, { ...row, sample: wrong, original: wrong }));
    assert.throws(() => workloadSample("replay", index, { ...row, original: undefined }));
    assert.throws(() => workloadSample("replay", index, { ...row, sample: { ...row.sample, key: "other" } }));
  }
});
test("reject missing, duplicate, malformed or wrong-version evidence", async () => {
  const a = all[0],
    row = { ...a, control: fixture(a, false), hidden: fixture(a, true) };
  const first = JSON.stringify(row);
  async function* stream(...lines: string[]) {
    yield* lines;
  }
  await assert.rejects(a3Evidence(stream(first)), /Missing/);
  await assert.rejects(a3Evidence(stream(first, first)), /schedule/);
  for (const wrong of [{ index: 3 }, { index: 2, operation: "submission" }, { index: 2, difference: "revision" }, { index: 2, matrix: "propose" }]) {
    await assert.rejects(a3Evidence(stream(first, JSON.stringify({ ...row, ...all[1], ...wrong }))), /schedule/);
  }
  await assert.rejects(a3Evidence(stream(first.replace(schema, "initiative-a3/2"))), /schedule/);
  await assert.rejects(a3Evidence(stream(first.replace("{", '{"matrix":"join",'))), /JSON.stringify/);
});
test("a complete manufactured stream is never a qualification verdict", async () => {
  async function* records() {
    let suffix = "";
    for (const a of all) {
      if (a.index === 1) suffix = JSON.stringify({ control: fixture(a, false), hidden: fixture(a, true) }).slice(1);
      yield JSON.stringify(a).slice(0, -1) + "," + suffix;
    }
    for (const verb of ["discovery", "propose", "join", "replay"] as const)
      for (let index = 1; index <= 2500; index++) yield JSON.stringify(workload(verb, index));
  }
  const result = await a3Evidence(records());
  assert.equal(result.cases.length, 24);
  assert.equal(new Set(result.cases.map((c) => JSON.stringify([c.matrix, c.difference, c.operation]))).size, 24);
  assert.equal(result.withinBounds, true);
  assert.equal(result.maxProcessingMs, 4);
  assert.equal(result.qualification, "inconclusive");
});
