import "./empty-homes.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { diagnosePrepare, endsRun, enrollSources, PilotStopped, pilotTasks, removeEngine, runCaseSequence } from "../experiments/handoff-pilot/pilot-tasks.mjs";
import { attemptErrors, CASES, maskAnswer, NO_ANSWER, scorerExport } from "../experiments/handoff-pilot/pilot-validate.mjs";
import { CasePacket } from "../src/knowledge/case-packet.ts";
import { ClaudeTaskTeardownError } from "../src/knowledge/claude-read-pilot.ts";

const windows = { skip: process.platform !== "win32" };
type Entry = Record<string, unknown>;
const FROZEN: Record<number, { sha256: string; receiver: string; order: readonly string[] }> = CASES;
const runSequence = runCaseSequence as unknown as (options: Record<string, unknown>) => Promise<void>;

/** A valid measured attempt for case `n`, in the frozen order. */
function attempt(n: number, change: (runs: Entry[]) => void = () => {}) {
  const frozen = FROZEN[n];
  const preparer = frozen.receiver === "codex" ? "claude" : "codex";
  const base = { mode: "execute", case: n, sourceZipSha256: frozen.sha256, toolCalls: { case_read: 2 }, revision: "r1", builds: BUILDS };
  const handoff = `# Handoff\n\nQuestion: case ${n}.`;
  const runs: Entry[] = [
    {
      ...base,
      maskedId: randomUUID(),
      role: "prepare-B",
      harness: preparer,
      outcome: "answer",
      withinLimit: true,
      handoff,
      handoffBytes: Buffer.byteLength(handoff),
      handoffSha256: createHash("sha256").update(handoff).digest("hex"),
    },
    { ...base, maskedId: randomUUID(), role: "prepare-C", harness: preparer, outcome: "answer", derivedContextBytes: 600, toolCalls: { memory_propose: 2 } },
    ...frozen.order.map((condition: string) => ({
      ...base,
      maskedId: randomUUID(),
      role: "receive",
      condition,
      harness: frozen.receiver,
      sender: preparer,
      outcome: "answer",
      answer: `Answer for case ${n}, citing source-01.txt.`,
      toolCalls: condition === "C" ? { case_read: 1, memory_search: 1 } : { case_read: 2 },
    })),
  ];
  change(runs);
  return runs;
}
const BUILDS = { claude: { version: "2.1.341", sha256: "a".repeat(64) }, codex: { version: "0.174.0-alpha.17", sha256: "b".repeat(64) } };
const receive = (runs: Entry[], condition: string) => runs.find((r) => r.role === "receive" && r.condition === condition) as Entry;

test("a complete measured attempt in the frozen order passes every gate; a timeout stays scoreable", () => {
  for (const n of [1, 2, 3, 4]) assert.deepEqual(attemptErrors(attempt(n), n), []);
  const timedOut = attempt(1, (runs) => Object.assign(receive(runs, "B"), { outcome: "timeout", answer: null }));
  assert.deepEqual(attemptErrors(timedOut, 1), []);
});

test("refusals, teardown, credit stops, rehearsals, other digests, order, harness and limits fail the attempt", () => {
  const failing: Array<[string, (runs: Entry[]) => void]> = [
    ["refused receiver", (r) => Object.assign(receive(r, "C"), { outcome: "refused", answer: null })],
    ["blank answer", (r) => Object.assign(receive(r, "A"), { answer: "  " })],
    ["teardown", (r) => Object.assign(receive(r, "A"), { outcome: "teardown-failure" })],
    ["credits", (r) => Object.assign(r[0], { creditsStop: true })],
    ["rehearsal", (r) => Object.assign(r[2], { mode: "rehearse" })],
    ["digest", (r) => Object.assign(r[1], { sourceZipSha256: "0".repeat(64) })],
    ["order", (r) => r.push(r.splice(2, 1)[0])],
    ["missing receiver", (r) => r.pop()],
    ["extra preparation", (r) => r.push({ ...r[0], maskedId: randomUUID() })],
    ["receiver harness", (r) => Object.assign(receive(r, "B"), { harness: "claude" })],
    ["handoff over limit", (r) => Object.assign(r[0], { withinLimit: false, handoffBytes: 5000 })],
    ["C spans over limit", (r) => Object.assign(r[1], { derivedContextBytes: 4097 })],
    ["blank handoff", (r) => Object.assign(r[0], { handoff: "", handoffBytes: 0, handoffSha256: createHash("sha256").update("").digest("hex") })],
    ["handoff size differs", (r) => Object.assign(r[0], { handoffBytes: 1 })],
    ["handoff digest differs", (r) => Object.assign(r[0], { handoffSha256: "0".repeat(64) })],
    ["preparations after receivers", (r) => r.push(...r.splice(0, 2))],
    ["unknown extra role", (r) => r.push({ ...r[2], role: "observer", maskedId: randomUUID() })],
    ["build changed within the attempt", (r) => Object.assign(r[3], { builds: { ...BUILDS, claude: { version: "2.1.345", sha256: "c".repeat(64) } } })],
    ["revision changed within the attempt", (r) => Object.assign(r[4], { revision: "r2" })],
    ["build changed during a task", (r) => Object.assign(r[2], { buildChanged: true })],
    [
      "no recorded builds",
      (r) => {
        for (const e of r) delete e.builds;
      },
    ],
    ["memory in A", (r) => Object.assign(receive(r, "A"), { toolCalls: { memory_read: 1 } })],
    ["memory in B's preparation", (r) => Object.assign(r[0], { toolCalls: { memory_search: 1 } })],
  ];
  for (const [label, change] of failing) assert.notDeepEqual(attemptErrors(attempt(1, change), 1), [], label);
});

test("the scorer's file needs exactly one valid attempt for every case and holds masked answers only", () => {
  const logs = [1, 2, 3, 4].map((n) => ({ log: `log-${n}`, runs: attempt(n) }));
  const ok = scorerExport(logs);
  assert.equal(ok.ok, true);
  assert.equal(ok.scorer?.length, 12);
  for (const entry of ok.scorer ?? []) assert.deepEqual(Object.keys(entry).sort(), ["answer", "case", "maskedId"]);
  assert.equal(new Set(ok.mapping?.map((m: Entry) => m.condition)).size, 3);
  // Missing coverage, an invalid attempt alone, or two valid attempts for one case write nothing.
  assert.equal(scorerExport(logs.slice(0, 3)).ok, false);
  const refused = attempt(4, (r) => Object.assign(receive(r, "B"), { outcome: "refused", answer: null }));
  assert.equal(scorerExport([...logs.slice(0, 3), { log: "rerun", runs: refused }]).ok, false);
  assert.equal(scorerExport([...logs, { log: "again", runs: attempt(4) }]).ok, false);
  // An aborted attempt beside one valid rerun is fine: the valid one is used.
  const merged = scorerExport([...logs, { log: "aborted", runs: refused }]);
  assert.equal(merged.ok, true);
  assert.ok(merged.mapping?.every((m: Entry) => m.log !== "aborted"));
  // A timeout is presented with a neutral statement, never a blank.
  const timedOut = [...logs.slice(1), { log: "t", runs: attempt(1, (r) => Object.assign(receive(r, "A"), { outcome: "timeout", answer: null })) }];
  assert.ok(scorerExport(timedOut).scorer?.some((e: Entry) => e.answer === NO_ANSWER));
  // A log from before entries named their builds needs the coordinator's explicit label, which the mapping shows.
  const unlabelled = attempt(4, (r) => {
    for (const e of r) {
      delete e.builds;
      delete e.revision;
    }
  });
  assert.equal(scorerExport([...logs.slice(0, 3), { log: "old", runs: unlabelled }]).ok, false);
  const labelled = scorerExport([...logs.slice(0, 3), { log: "old", runs: unlabelled, label: { revision: "f520be7", builds: BUILDS } }]);
  assert.equal(labelled.ok, true);
  assert.ok(labelled.mapping?.some((m: Entry) => m.log === "old" && m.labelled === true && m.revision === "f520be7"));
  // An owner-declared failed condition C preparation: only that gate is waived, and C is scored as no answer.
  const failedPrep = attempt(1, (r) => Object.assign(r[1], { outcome: "timeout", derivedContextBytes: 0, answer: null }));
  const withFailed = [...logs.slice(1), { log: "first", runs: failedPrep }];
  assert.equal(scorerExport(withFailed).ok, false);
  const declared = scorerExport(withFailed, { failedPreparations: [{ log: "first", case: 1 }] as never[] });
  assert.equal(declared.ok, true);
  const c1 = declared.mapping?.find((m: Entry) => m.case === 1 && m.condition === "C");
  assert.equal(c1?.outcome, "failed-preparation");
  assert.equal(c1?.failedPreparation, true);
  assert.equal(declared.scorer?.find((e: Entry) => e.maskedId === c1?.maskedId)?.answer, NO_ANSWER);
  // A and B of that attempt are still scored as answered.
  assert.ok(declared.mapping?.filter((m: Entry) => m.case === 1 && m.condition !== "C").every((m: Entry) => m.outcome === "answer"));
  // Any other failure in that attempt still blocks it.
  const alsoRefused = attempt(1, (r) => {
    Object.assign(r[1], { outcome: "timeout", derivedContextBytes: 0 });
    Object.assign(receive(r, "B"), { outcome: "refused", answer: null });
  });
  assert.equal(scorerExport([...logs.slice(1), { log: "first", runs: alsoRefused }], { failedPreparations: [{ log: "first", case: 1 }] as never[] }).ok, false);
  const wrongHarness = attempt(1, (r) => Object.assign(r[1], { outcome: "timeout", harness: "codex" }));
  assert.equal(
    scorerExport([...logs.slice(1), { log: "first", runs: wrongHarness }], { failedPreparations: [{ log: "first", case: 1 }] as never[] }).ok,
    false,
  );
  // Malformed or incomplete preparation evidence is never waivable.
  for (const [label, change] of [
    ["missing outcome", (r: Entry[]) => Object.assign(r[1], { outcome: undefined, derivedContextBytes: 0 })],
    ["unknown outcome", (r: Entry[]) => Object.assign(r[1], { outcome: "interrupted", derivedContextBytes: 0 })],
    ["answer without bytes", (r: Entry[]) => delete r[1].derivedContextBytes],
  ] as const) {
    const runs = attempt(1, change);
    assert.equal(scorerExport([...logs.slice(1), { log: "first", runs }], { failedPreparations: [{ log: "first", case: 1 }] as never[] }).ok, false, label);
  }
  // A receiver row relabelled with its condition as its role fails the sequence, and the export never drops a row.
  const relabelled = attempt(1, (r) => {
    Object.assign(r[1], { outcome: "timeout", derivedContextBytes: 0 });
    Object.assign(receive(r, "C"), { role: "C" });
  });
  assert.notDeepEqual(attemptErrors(relabelled, 1), []);
  assert.equal(scorerExport([...logs.slice(1), { log: "first", runs: relabelled }], { failedPreparations: [{ log: "first", case: 1 }] as never[] }).ok, false);
  const rows = (declared.mapping ?? []).map((m: Entry) => `${m.case} ${m.condition}`);
  assert.equal(rows.length, 12);
  assert.equal(new Set(rows).size, 12);
  // A declaration naming an attempt that isn't the one used blocks the export.
  assert.equal(scorerExport([...withFailed, { log: "valid", runs: attempt(1) }], { failedPreparations: [{ log: "first", case: 1 }] as never[] }).ok, false);
  // The declaration must name a real attempt whose preparation actually failed.
  assert.equal(scorerExport(logs, { failedPreparations: [{ log: "log-1", case: 1 }] as never[] }).ok, false);
  assert.equal(
    scorerExport(withFailed, {
      failedPreparations: [
        { log: "first", case: 1 },
        { log: "missing", case: 2 },
      ] as never[],
    }).ok,
    false,
  );
  // Rehearsal logs never make a measured scorer's file.
  assert.equal(scorerExport(logs.map((l) => ({ ...l, runs: l.runs.map((r) => ({ ...r, mode: "rehearse" })) }))).ok, false);
});

test("masking replaces explicit condition references only, and anything that may still reveal one needs review", () => {
  assert.deepEqual(maskAnswer("Per handoff.md and the prepared handoff note, memory_search found it in shared memory."), {
    masked: "Per [packet file] and the prepared [context], [tool] found it in [context].",
    replaced: 4,
    residual: ["prepared"],
  });
  assert.equal(maskAnswer("Two unverified observations agree.").masked, "Two [context] agree.");
  // Ordinary words stay as written, so a substantive answer is not altered; they are listed for the coordinator.
  const memory = maskAnswer("The feature stores agent memory per project.");
  assert.equal(memory.masked, "The feature stores agent memory per project.");
  assert.deepEqual(memory.residual, ["memory"]);
  const logs = [1, 2, 3, 4].map((n) => ({ log: `log-${n}`, runs: attempt(n) }));
  Object.assign(receive(logs[0].runs, "C"), { answer: "The memory feature was approved." });
  const flagged = scorerExport(logs);
  assert.equal(flagged.ok, false);
  const id = String(receive(logs[0].runs, "C").maskedId);
  assert.deepEqual(flagged.review, [{ maskedId: id, residual: ["memory"] }]);
  assert.equal(scorerExport(logs, { accepted: [id] as never[] }).ok, true);
});

/** A case sequence with scripted outcomes for each task, recording which tasks started. */
async function sequence(outcomes: Record<string, Entry>, spans = "plain") {
  const started: string[] = [];
  const logged: Entry[] = [];
  const body = spans === "plain" ? "x".repeat(200) : "€".repeat(1400);
  const engine = { db: { prepare: () => ({ all: () => [{ start: 0, end: 1400, body }] }) } };
  const runTask = async (_e: unknown, _h: string, role: string) => {
    started.push(role);
    return { outcome: "answer", answer: "ok", toolCalls: {}, ...outcomes[role] };
  };
  const packet = { withHandoff: () => packet };
  const error = await runSequence({
    engine,
    packet,
    frozen: FROZEN[1],
    setup: { enrollment: randomUUID() },
    runTask,
    log: (e: Entry) => logged.push(e),
    prompts: {},
    limits: { prepare: 1, receive: 1 },
    n: 1,
  }).then(
    () => null,
    (e: Error) => e,
  );
  return { started, logged, error };
}

test("a teardown failure or unverified credits stop the run after logging; nothing else starts", async () => {
  const teardown = await sequence({ "prepare-C": { outcome: "teardown-failure" } });
  assert.ok(teardown.error instanceof PilotStopped);
  assert.deepEqual(teardown.started, ["prepare-B", "prepare-C"]);
  assert.equal(teardown.logged.at(-1)?.outcome, "teardown-failure");
  const credits = await sequence({ A: { creditsStop: true } });
  assert.ok(credits.error instanceof PilotStopped);
  assert.deepEqual(credits.started, ["prepare-B", "prepare-C", "A"]);
  const changed = await sequence({ C: { buildChanged: true } });
  assert.ok(changed.error instanceof PilotStopped);
  assert.deepEqual(changed.started, ["prepare-B", "prepare-C", "A", "B", "C"]);
  const blank = await sequence({ "prepare-B": { answer: "   " } });
  assert.match(String(blank.error?.message), /blank/);
  assert.deepEqual(blank.started, ["prepare-B"]);
  const refused = await sequence({ B: { outcome: "refused", refusal: "unavailable" } });
  assert.ok(refused.error && !(refused.error instanceof PilotStopped));
  assert.deepEqual(refused.started, ["prepare-B", "prepare-C", "A", "B"]);
  assert.equal((await sequence({})).error, null);
});

test("condition C never runs on marked spans over 4 KiB in UTF-8, even within the character count", async () => {
  // 1,400 three-byte characters: under 4,096 characters, over 4,096 bytes.
  const over = await sequence({}, "multibyte");
  assert.match(String(over.error?.message), /over 4096 bytes/);
  assert.deepEqual(over.started, ["prepare-B", "prepare-C"]);
  assert.equal(over.logged.at(-1)?.derivedContextBytes, 4200);
});

test("pilot engine: a case-only unit is refused memory, and teardown failure at the deadline is fatal", windows, async () => {
  const { startPilotEngine } = await import("../experiments/handoff-pilot/pilot-engine.mjs" as string);
  const engine = await startPilotEngine();
  try {
    const packet = new CasePacket("generated", new Map([["source-01.txt", "Isolation probe record."]]));
    const setup = await enrollSources(engine, packet);
    const reached: Record<string, unknown> = {};
    const probe = () => async (task: { unit: string; audience: string; profile: string; ready: (s: string, a: () => boolean) => void }) => {
      task.ready(randomUUID(), () => true);
      const caller = { unit: task.unit, audience: task.audience, profile: task.profile };
      reached[task.unit] = engine.store.search(caller, "Isolation", randomUUID(), () => true);
      return "done";
    };
    const { runTask } = pilotTasks({ genuine: false, models: { claude: { url: "", token: "" } }, launchers: { claude: probe } });
    const a = await runTask(engine, "claude", "A", packet, "prompt", 60_000, setup);
    const c = await runTask(engine, "claude", "C", packet, "prompt", 60_000, setup);
    assert.equal(a.outcome, "answer");
    assert.equal(reached[String(a.unit)], null, "A case-only unit, correctly authenticated, retrieves no memory.");
    assert.equal((reached[String(c.unit)] as { matches: unknown[] } | null)?.matches.length, 1);
    // A teardown failure reported at the deadline is a teardown failure, never a timeout.
    const late = () => async () => {
      await new Promise((r) => setTimeout(r, 2600));
      throw new ClaudeTaskTeardownError();
    };
    const { runTask: failing } = pilotTasks({ genuine: false, models: { claude: { url: "", token: "" } }, launchers: { claude: late } });
    assert.equal((await failing(engine, "claude", "A", packet, "prompt", 3000, setup)).outcome, "teardown-failure");
    // A refusal just before the deadline stays a refusal; only the engine's own deadline makes a timeout.
    const refusing = () => async () => {
      await new Promise((r) => setTimeout(r, 2600));
      throw Error("Claude task protocol unavailable.");
    };
    const { runTask: refused } = pilotTasks({ genuine: false, models: { claude: { url: "", token: "" } }, launchers: { claude: refusing } });
    assert.equal((await refused(engine, "claude", "A", packet, "prompt", 3000, setup)).outcome, "refused");
    // A refusal seen before the deadline stays a refusal even when its cleanup runs past it.
    const slowCleanup = () => async (task: { failing?: () => void }) => {
      await new Promise((r) => setTimeout(r, 2600));
      task.failing?.();
      await new Promise((r) => setTimeout(r, 1000));
      throw Error("Claude task protocol unavailable.");
    };
    const { runTask: slow } = pilotTasks({ genuine: false, models: { claude: { url: "", token: "" } }, launchers: { claude: slowCleanup } });
    assert.equal((await slow(engine, "claude", "A", packet, "prompt", 3000, setup)).outcome, "refused");
    const waiting = () => async (task: { signal: AbortSignal; failing?: () => void }) => {
      await new Promise((r) => task.signal.addEventListener("abort", r, { once: true }));
      task.failing?.();
      await new Promise((r) => setTimeout(r, 500));
      throw Error("Claude task launch unavailable.");
    };
    const { runTask: deadline } = pilotTasks({ genuine: false, models: { claude: { url: "", token: "" } }, launchers: { claude: waiting } });
    assert.equal((await deadline(engine, "claude", "A", packet, "prompt", 1500, setup)).outcome, "timeout");
  } finally {
    await removeEngine(engine);
  }
});

test("memory call diagnostics are shape-only and never change the store's results", async () => {
  const { recordMemoryCalls } = await import("../experiments/handoff-pilot/pilot-engine.mjs" as string);
  const revision = randomUUID();
  const digest = "e".repeat(64);
  const stub = () => {
    const receipt = { id: "c1" };
    const source = { quote: "secret text" };
    return {
      receipt,
      source,
      search: (_caller: unknown, query: string, ..._rest: unknown[]) => (query === "none" ? null : { matches: [{ revision, digest }] }),
      read: (_caller: unknown, r: string, d: string, ..._rest: unknown[]) => (r === revision && d === digest ? source : null),
      propose: (..._args: unknown[]) => receipt,
    };
  };
  // A failing diagnostic leaves every result as the store returned it.
  const failing = stub();
  const broken = new Map();
  broken.set = () => {
    throw Error("diagnostic failure");
  };
  recordMemoryCalls(failing, broken);
  const caller = { unit: "u" };
  assert.deepEqual(
    failing.search(caller, "query", "q", () => true),
    { matches: [{ revision, digest }] },
  );
  assert.equal(
    failing.read(caller, revision, digest, "q", () => true),
    failing.source,
  );
  assert.equal(
    failing.propose(caller, { revision, digest, start: 0, end: 4 }, "q", () => true),
    failing.receipt,
  );

  const store = stub();
  const calls = new Map();
  recordMemoryCalls(store, calls);
  store.search(caller, "none", "q1", () => true);
  store.search(caller, "query", "q2", () => true);
  store.read(caller, revision, digest, "q3", () => true);
  store.read(caller, digest, revision, "q4", () => true);
  const outside = randomUUID();
  store.read(caller, outside, digest, "q5", () => true);
  store.propose(caller, { revision: outside, digest: "f".repeat(64), start: 10, end: 400, note: "extra-key-name" }, "q6", () => true);
  const recorded = calls.get("u");
  assert.deepEqual(
    recorded.map((c: Record<string, unknown>) => [c.op, c.ok ?? c.accepted, "hits" in c ? c.hits : c.pairIssued]),
    [
      ["search", false, null],
      ["search", true, 1],
      ["read", true, true],
      ["read", false, false],
      ["read", false, false],
      ["propose", true, false],
    ],
  );
  assert.equal(recorded[3].swapped, true);
  assert.equal(recorded[4].revisionUuid, true);
  assert.equal(recorded[4].revisionIssued, false);
  assert.deepEqual(recorded[5].present, { revision: true, digest: true, start: true, end: true });
  assert.equal(recorded[5].otherKeys, 1);
  assert.equal(recorded[5].span, "over-256");
  // Nothing named: no handle, digest, query, key name or source text.
  const text = JSON.stringify(recorded);
  for (const leaked of [revision, outside, digest, "f".repeat(64), "query", "extra-key-name", "secret text"]) assert.ok(!text.includes(leaked), leaked);
});

test("an unscored preparation diagnosis keeps only content-free facts and stops on the same fatal conditions", async () => {
  const diagnose = async (result: Entry, failingWrite = false) => {
    const written: Entry[] = [];
    const started: string[] = [];
    const runTask = async (_engine: unknown, harness: string, role: string, _packet: unknown, prompt: string, limit: number) => {
      started.push(`${harness} ${role} ${prompt} ${limit}`);
      return {
        answer: "secret answer",
        outcome: "answer",
        activeMs: 5,
        toolCalls: {},
        memoryOutcomes: {},
        revision: "r1",
        builds: BUILDS,
        ...result,
      };
    };
    let error: unknown;
    try {
      await diagnosePrepare({
        engine: {},
        packet: {},
        frozen: CASES[1],
        setup: { enrollment: "e", records: 3 },
        runTask,
        prompts: { prepareC: "frozen-prepare-c" },
        limits: { prepare: 600000 },
        n: 1,
        write: (r: Entry) => {
          if (failingWrite) throw Object.assign(Error("no space"), { code: "ENOSPC" });
          written.push(r);
        },
        spans: () => ({ candidates: 0, derivedContextBytes: 0 }),
      });
    } catch (e) {
      error = e;
    }
    return { written, started, error };
  };
  // Case 1 is prepared by Claude, with the frozen prompt and limit; the answer is never written.
  const timeout = await diagnose({ outcome: "timeout", answer: undefined });
  assert.equal(timeout.error, undefined);
  assert.deepEqual(timeout.started, ["claude prepare-C frozen-prepare-c 600000"]);
  assert.equal(timeout.written[0].outcome, "timeout");
  assert.equal(timeout.written[0].scored, false);
  assert.ok(!JSON.stringify((await diagnose({})).written).includes("secret answer"));
  for (const [fatal, flag] of [
    [{ outcome: "teardown-failure" }, "outcome"],
    [{ buildChanged: true }, "buildChanged"],
    [{ creditsStop: true, credits: { used: "unverified" } }, "creditsStop"],
  ] as const) {
    const r = await diagnose(fatal);
    assert.ok(r.error instanceof PilotStopped, flag);
    assert.equal(r.written.length, 1);
    assert.equal(r.written[0][flag], fatal[flag as keyof typeof fatal]);
    // A fatal condition still stops the run when the record can't be saved.
    assert.ok((await diagnose(fatal, true)).error instanceof PilotStopped, flag);
  }
  // A failed save of an ordinary diagnosis fails the command too.
  const unsaved = await diagnose({ outcome: "timeout" }, true);
  assert.equal((unsaved.error as { code?: string })?.code, "ENOSPC");
  assert.equal(endsRun(unsaved.error, { diagnose: true }), true);
  assert.equal(endsRun(unsaved.error), false);
  assert.equal(endsRun(new PilotStopped("stop")), true);
});

test("mask-answers refuses a pair option without its value", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ac-mask-cli-"));
  const logs = [1, 2, 3, 4].map((n) => {
    const file = join(dir, `log-${n}.jsonl`);
    writeFileSync(
      file,
      `${attempt(n)
        .map((r) => JSON.stringify(r))
        .join("\n")}\n`,
    );
    return file;
  });
  const script = fileURLToPath(new URL("../experiments/handoff-pilot/mask-answers.mjs", import.meta.url));
  const run = (...extra: string[]) => execFileSync(process.execPath, [script, "--out", join(dir, "out"), ...logs, ...extra], { stdio: "pipe" });
  for (const extra of [
    ["--failed-preparation"],
    ["--failed-preparation", "--accept"],
    ["--failed-preparation", "=1"],
    ["--failed-preparation", `${logs[0]}=`],
    ["--failed-preparation", `${logs[0]}=9`],
    ["--failed-preparation", "other.jsonl=1"],
    ["--label"],
  ])
    assert.throws(() => run(...extra), Error, extra.join(" "));
  // The same logs without the stray option export normally.
  try {
    run();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
