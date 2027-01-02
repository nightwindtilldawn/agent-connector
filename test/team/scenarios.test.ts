// The register of the owner's 36 scenarios (test/team/scenarios.ts) is whole: every scenario is there and filled in,
// and every test it names exists and runs. Whether those tests pass is what `npm run team:scenarios` records.
import "./homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SCENARIOS, type Scenario } from "./scenarios.ts";
import { type Outcome, resultOf } from "./scenarios-result.ts";
import { asked, runScenarios } from "./scenarios-run.ts";
import { declared } from "./scenarios-titles.ts";

const ROOT = join(import.meta.dirname, "..", "..");

test("Scenarios: the register has all 36, each with its states, and none without a test or what is missing", () => {
  assert.deepEqual(
    SCENARIOS.map((s) => s.n),
    Array.from({ length: 36 }, (_, i) => i + 1),
  );
  for (const s of SCENARIOS) {
    for (const field of ["title", "initial", "expected", "recovery", "final"] as const) assert.ok(s[field].trim(), `${s.n}: ${field}`);
    assert.ok(s.tests.length || s.missing?.length, `${s.n} names no test and nothing missing`);
    for (const m of s.missing ?? []) {
      assert.ok(m.what.trim(), `${s.n}: what is missing`);
      assert.ok(m.gap === null || /^G\d+$/.test(m.gap), `${s.n}: ${m.gap} is no gap's number`);
    }
    const names = s.tests.map((t) => `${t.file}: ${t.test}`);
    assert.equal(new Set(names).size, names.length, `${s.n} names a test twice`);
    for (const t of s.tests) assert.ok(t.shows.trim(), `${s.n}: what "${t.test}" asserts`);
  }
});

test("Scenarios: every test the register names is declared once in its file, and none is skipped", () => {
  const files = new Map<string, ReturnType<typeof declared>>();
  const of = (file: string) => {
    if (!files.has(file)) files.set(file, declared(file, readFileSync(join(ROOT, file), "utf8")));
    return files.get(file)!;
  };
  for (const s of SCENARIOS)
    for (const t of s.tests) {
      const like = of(t.declaredIn ?? t.file).filter((d) => d.matches(t.test));
      // A title written out is that test's. One made from a template counts where no title is the name itself.
      const found = like.some((d) => d.exact) ? like.filter((d) => d.exact) : like;
      assert.equal(found.length, 1, `${s.n}: ${found.length} tests called "${t.test}" in ${t.declaredIn ?? t.file}`);
      assert.equal(found[0]!.skipped, false, `${s.n}: "${t.test}" is skipped`);
      if (t.declaredIn)
        assert.ok(readFileSync(join(ROOT, t.file), "utf8").includes(t.declaredIn.split("/").at(-1)!), `${t.file} runs what ${t.declaredIn} declares`);
    }
});

test("Scenarios: a test that is skipped, in any way it can be said, is read as skipped", () => {
  const read = declared(
    "made-up.ts",
    `test("runs", () => {}); test("has options", { timeout: 5 }, () => { test("is a subtest", () => {}); });
     test.skip("one", () => {}); test.todo("two"); test("three", { skip: "why" }, () => {}); test("four", notYet("why"), () => {});
     for (const n of [1]) test(\`made \${n} (here)\`, () => {});`,
  );
  assert.deepEqual(
    read.map((d) => [d.title, d.skipped]),
    [
      ["runs", false],
      ["has options", false],
      ["one", true],
      ["two", true],
      ["three", true],
      ["four", true],
      ["made … (here)", false],
    ],
  );
  assert.deepEqual([read.at(-1)!.matches("made 1 (here)"), read.at(-1)!.matches("made 1 there")], [true, false]);
});

test("Scenarios: only a scenario whose every test ran and passed, with nothing missing, is a pass", () => {
  const ran: Outcome = { passed: true, skipped: false, ms: 5 };
  const scenario: Scenario = { ...SCENARIOS[0]!, tests: SCENARIOS[0]!.tests.slice(0, 2), missing: undefined };
  const result = (outcomes: Array<Outcome | null>, missing?: Scenario["missing"]) => resultOf({ ...scenario, missing }, outcomes);
  assert.equal(result([ran, ran]), "pass");
  assert.equal(result([ran, null]), "not proven", "one that didn't run");
  assert.equal(result([ran, { ...ran, skipped: true }]), "not proven", "one that was skipped is reported as passed by the test runner");
  assert.equal(result([ran, ran], [{ gap: "G1", what: "Something." }]), "not proven");
  assert.equal(result([ran, { ...ran, passed: false }], [{ gap: "G1", what: "Something." }]), "fail");
  assert.equal(resultOf({ ...scenario, tests: [], missing: undefined }, []), "not proven", "nothing ran, so nothing is proven");
});

// The runner itself, on a test file made here: what it says of a test is what that test did, and never more.
test("Scenarios: the record says passed only of a test that ran and passed, and keeps what it measured", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-scenarios-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "made-up.test.mjs");
  writeFileSync(
    file,
    `import test from "node:test"; import { writeFileSync } from "node:fs"; import { join } from "node:path";
     test("holds (1.5)", () => writeFileSync(join(process.env.AC_SCENARIO_EVIDENCE, "1.jsonl"), JSON.stringify({ test: "holds (1.5)", what: "Minutes", value: 7 })));
     test("fails", () => { throw new Error("it broke"); });
     test("leaves itself out", (t) => t.skip("not here"));
     test("has a failing part", async (t) => { await t.test("holds (1.5)", () => { throw new Error("inside"); }); });
     test("isn't asked for", () => { throw new Error("it ran"); });`,
  );
  const out = join(dir, "out");
  const of = (n: number, ...names: string[]): Scenario => ({
    ...SCENARIOS[n - 1]!,
    missing: undefined,
    tests: names.map((name) => ({ file, test: name, shows: `Shows ${name}.` })),
  });
  const asking = [
    of(1, "holds (1.5)"),
    of(2, "holds (1.5)", "fails"),
    of(3, "leaves itself out"),
    of(4, "holds (1.5)", "isn't there"),
    of(5, "has a failing part"),
  ];
  const record = await runScenarios(asking, out);
  assert.deepEqual(
    record.scenarios.map((s) => [s.result, ...s.evidence.map((e) => e.outcome)]),
    [
      ["pass", "passed"],
      ["fail", "passed", "failed"],
      ["not proven", "skipped"],
      ["not proven", "passed", "didn't run"],
      ["fail", "failed"],
    ],
  );
  assert.deepEqual(record.scenarios[0]!.evidence[0]!.measured, [{ what: "Minutes", value: 7 }]);
  assert.match(record.scenarios[1]!.evidence[1]!.error ?? "", /it broke/);
  assert.deepEqual(JSON.parse(readFileSync(join(out, "scenarios.json"), "utf8")), JSON.parse(JSON.stringify(record)));
  const page = readFileSync(join(out, "scenarios.md"), "utf8");
  assert.match(page, /\*\*1 pass, 2 fail, 2 not proven\.\*\* Only 5 of the 36 scenarios were asked for\./);
  for (const said of ["Initial state", "Expected behavior", "Actual behavior", "Recovery action", "Final state", "Evidence"])
    assert.equal(page.split(`- **${said}:**`).length - 1, 5, said);
  assert.ok(readFileSync(join(out, record.scenarios[0]!.evidence[0]!.log), "utf8").includes("holds (1.5)"));
});

test("Scenarios: the command runs the scenarios it was given, all without one, and nothing when it doesn't understand", () => {
  assert.deepEqual([asked([]).scenarios.length, asked(["9", "26", "9"]).scenarios.map((s) => s.n)], [36, [9, 26]]);
  assert.deepEqual([asked(["--out", "x", "--lanes", "2"]).out, asked(["--lanes", "2"]).lanes], ["x", 2]);
  for (const bad of [["0"], ["37"], ["--out"], ["--lanes", "0"], ["nine"], ["--list"]]) assert.throws(() => asked(bad), /Not understood/, bad.join(" "));
});
