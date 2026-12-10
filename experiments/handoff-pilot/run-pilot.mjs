// Windows-only runner for the frozen Stage 8A acceptance pilot. See docs/stage-8a-pilot-runner.md.
//
//   node experiments/handoff-pilot/run-pilot.mjs --rehearse --cases <dir> --out <dir> [--case N]
//   node experiments/handoff-pilot/run-pilot.mjs --execute  --cases <dir> --out <dir> [--case N]
//
// `--cases` is the folder holding the frozen case-N.zip archives. Each is verified against its frozen digest.
// `--rehearse` uses scripted models on 127.0.0.1. `--execute` uses the owner's dedicated Claude subscription and
// ChatGPT sign-in, never paid usage. Raw answers, the condition mapping and timings go to `--out`, which must be
// outside this checkout. The answer key is never read here.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startPilotEngine } from "./pilot-engine.mjs";
import { PILOT_PROMPTS } from "./prompts.mjs";
import { startClaudeScripted, startCodexScripted } from "./scripted-agents.mjs";

/** Frozen 3 December 2026: the case archive digests, receivers and condition order. */
export const CASES = Object.freeze({
  1: { sha256: "8f6d3699b350f6542cbc1689d39dc5d3b4d2db0fbac90d151917c4f17dcd4239", receiver: "codex", order: ["A", "B", "C"] },
  2: { sha256: "3650a4536fa565a8f990681816b2e2ece22c8adeaa80bd3cc2cf3ba643688765", receiver: "claude", order: ["B", "C", "A"] },
  3: { sha256: "2482cfc3a22c4f31c4b18f2190ca202970194f6ca0d8938b4627ab2d68c85a01", receiver: "codex", order: ["C", "A", "B"] },
  4: { sha256: "d060affb51155af7fb3f37822a62518d53605303121a80fa6435f51fc5b3a4a8", receiver: "claude", order: ["A", "C", "B"] },
});
const RECEIVE_MS = 20 * 60 * 1000;
const PREPARE_MS = 10 * 60 * 1000;
const CHUNK = 3500;

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const mode = args.includes("--execute") ? "execute" : args.includes("--rehearse") ? "rehearse" : undefined;
const casesDir = flag("--cases");
const outDir = flag("--out");
const only = flag("--case");
const repo = fileURLToPath(new URL("../../", import.meta.url));
if (process.platform !== "win32" || !mode || !casesDir || !outDir || (only && !CASES[only])) throw Error("Usage: see the header of run-pilot.mjs.");
if (resolve(outDir).toLowerCase().startsWith(resolve(repo).toLowerCase())) throw Error("--out must be outside this checkout.");
const genuine = mode === "execute";

const { loadCasePacket } = await import("../../src/knowledge/case-packet.ts");
const { ClaudeReadPilot, PILOT_AUDIENCE } = await import("../../src/knowledge/claude-read-pilot.ts");
const { nativePilotTools } = await import("../../src/knowledge/claude-read-launch.ts");
const { claudePilotProfile, createPilotClaudeTaskLauncher } = await import("../../src/knowledge/claude-task-launcher.ts");
const { codexPilotProfile, createCodexTaskLauncher } = await import("../../src/knowledge/codex-task-launcher.ts");
const { OwnerCuration } = await import("../../src/knowledge/curation.ts");
const { KnowledgeEnrollment } = await import("../../src/knowledge/enrollment.ts");
const { AuditLog } = await import("../../src/messaging/audit.ts");

mkdirSync(outDir, { recursive: true });
const runLog = join(outDir, `${mode}-runs.jsonl`);
const sha = (text) => createHash("sha256").update(text).digest("hex");
// The prompts are fixed before any run, and their digests are recorded with every attempt.
writeFileSync(
  join(outDir, `${mode}-prompts.json`),
  JSON.stringify(Object.fromEntries(Object.entries(PILOT_PROMPTS).map(([k, v]) => [k, { sha256: sha(v), text: v }])), null, 2),
);

const models = genuine ? {} : { claude: await startClaudeScripted(), codex: await startCodexScripted() };
const other = (harness) => (harness === "codex" ? "claude" : "codex");
const memoryFor = { A: "none", B: "none", C: "read", "prepare-B": "none", "prepare-C": "observe" };

/** One isolated task on one harness, through ClaudeReadPilot so the unit, grant, trust and audit are the engine's own. */
async function runTask(engine, harness, role, packet, prompt, limitMs, setup) {
  const memory = memoryFor[role];
  const recipient = genuine ? "subscription" : "loopback";
  const counts = {};
  const count = (name) => (counts[name] = (counts[name] ?? 0) + 1);
  let profile;
  let launch;
  if (harness === "codex") {
    profile = codexPilotProfile(memory, genuine);
    launch = createCodexTaskLauncher({
      store: engine.store,
      profile,
      ...(genuine ? { subscription: true } : { modelUrl: models.codex.url }),
      pilot: { packet, memory },
      // Memory calls are counted from the audit below, for both harnesses alike.
      checkpoint: (stage) => stage.startsWith("call:case_") && count(stage.slice(5)),
    });
  } else {
    const tools = nativePilotTools[memory];
    profile = claudePilotProfile(tools, recipient);
    launch = createPilotClaudeTaskLauncher({
      root: engine.root,
      dataDir: engine.dataDir,
      profile,
      admission: engine.admission,
      tools,
      deadlineMs: limitMs,
      ...(genuine ? {} : { loopback: { modelUrl: models.claude.url, modelToken: models.claude.token } }),
    });
  }
  let unit;
  const pilot = new ClaudeReadPilot(engine.db, engine.store, profile, async (task) => {
    unit = task.unit;
    engine.packets.set(task.unit, packet);
    try {
      return await launch(task);
    } finally {
      engine.packets.delete(task.unit);
    }
  }, limitMs, () => true, memory === "observe");
  pilot.change({ action: "trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
  const view = pilot.view(setup.enrollment);
  const text = genuine ? prompt : `${prompt}\n[rehearsal role: ${role}]`;
  const started = Date.now();
  let answer = null;
  let outcome = "answer";
  try {
    ({ answer } = await pilot.run(
      { enrollment: setup.enrollment, collection: view.collection.id, epoch: view.epoch, prompt: text, observe: memory === "observe" },
      new AbortController().signal,
      () => {},
    ));
  } catch (error) {
    outcome = Date.now() - started >= limitMs - 2000 ? "timeout" : "refused";
    if (process.env.PILOT_DEBUG) console.error("[pilot-debug]", role, harness, error?.message, error?.stack?.split("\n").slice(1, 4).join(" | "));
  } finally {
    pilot.change({ action: "withdraw-trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
  }
  const ended = Date.now();
  for (const r of new AuditLog(engine.db).recent().filter((r) => r.subject === unit && ["search", "read", "propose"].includes(r.action)))
    count(`memory_${r.action}`);
  if (harness === "claude") for (const [name, n] of Object.entries(engine.caseCalls.get(unit) ?? {})) counts[name] = n;
  return { unit, answer, outcome, started, ended, activeMs: ended - started, toolCalls: counts, profile, promptSha256: sha(prompt) };
}

/** Enrolls every packet file as owner records of at most CHUNK characters, each labelled with its file and position. */
async function enrollSources(engine, packet) {
  const ok = async (path, body) => {
    const r = await engine.owner(path, body);
    assert.equal(r.status, 200, r.body?.error);
    return r.body;
  };
  const enrollment = randomUUID();
  const project = await ok("/api/v1/messaging/projects", { action: "register", path: engine.workspace });
  await ok("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: project.root });
  const items = [];
  const audit = new AuditLog(engine.db);
  for (const [path, text] of packet.entries()) {
    const points = Array.from(text);
    for (let start = 0; start < Math.max(points.length, 1); start += CHUNK) {
      const end = Math.min(points.length, start + CHUNK);
      const id = randomUUID();
      const body = `[${path}, characters ${start}-${end} of ${points.length}]\n${points.slice(start, end).join("")}`;
      // The owner-approved frozen text goes in unchanged. The workbench's best-effort warning for owner-typed text
      // flags placeholder paths, regex literals and digests in these historical sources, and trims whitespace.
      engine.db
        .prepare(
          "INSERT INTO knowledge_revisions (id,enrollment,item,predecessor,digest,body,grounds,observed_at,intake_collection) VALUES (?,?,?,NULL,?,?,NULL,?,NULL)",
        )
        .run(id, enrollment, id, sha(body), body, Date.now());
      audit.record({ kind: "user" }, "knowledge-submit", id, "recorded");
      items.push(id);
    }
  }
  engine.store.configure(enrollment, { name: "Pilot case sources", audience: PILOT_AUDIENCE, includeNew: false }, null);
  // Each change gives the collection a new ID, so read it again before every batch.
  for (let i = 0; i < items.length; i += 50) engine.store.classify(enrollment, engine.store.view(enrollment).collection.id, items.slice(i, i + 50), true);
  return { enrollment, records: items.length };
}

async function runCase(n) {
  const frozen = CASES[n];
  const packet = loadCasePacket(join(casesDir, `case-${n}.zip`), frozen.sha256);
  const engine = await startPilotEngine();
  const records = [];
  const log = (entry) => {
    const full = { mode, case: Number(n), maskedId: randomUUID(), ...entry };
    appendFileSync(runLog, `${JSON.stringify(full)}\n`);
    records.push(full);
    return full;
  };
  try {
    const setup = await enrollSources(engine, packet);
    const receiver = frozen.receiver;
    const preparer = other(receiver);
    // Preparation by the other harness: the handoff for B, observations on the enrolled sources for C.
    const prepB = await runTask(engine, preparer, "prepare-B", packet, PILOT_PROMPTS.prepareB, PREPARE_MS, setup);
    const handoff = (prepB.answer ?? "").slice(0, 4096);
    const handoffOk = prepB.outcome === "answer" && Buffer.byteLength(prepB.answer ?? "", "utf8") <= 4096;
    log({ role: "prepare-B", harness: preparer, ...prepB, answer: undefined, handoffSha256: sha(handoff), handoffBytes: Buffer.byteLength(handoff), withinLimit: handoffOk });
    writeFileSync(join(outDir, `${mode}-case-${n}-handoff.md`), handoff);
    const prepC = await runTask(engine, preparer, "prepare-C", packet, PILOT_PROMPTS.prepareC, PREPARE_MS, setup);
    const curation = new OwnerCuration(engine.db, new KnowledgeEnrollment(engine.db));
    const candidates = curation.candidates(setup.enrollment).rows;
    const derived = candidates.reduce((sum, c) => sum + Buffer.byteLength(c.excerpt ?? "", "utf8"), 0);
    log({ role: "prepare-C", harness: preparer, ...prepC, answer: undefined, candidates: candidates.length, derivedContextBytes: derived });
    for (const condition of frozen.order) {
      const p = condition === "B" ? packet.withHandoff(handoff) : packet;
      const result = await runTask(engine, receiver, condition, p, PILOT_PROMPTS[`receive${condition}`], RECEIVE_MS, setup);
      log({ role: "receive", condition, harness: receiver, sender: preparer, ...result });
    }
    return { case: Number(n), records: setup.records, runs: records.length };
  } finally {
    await engine.close();
    const temp = await realpath(tmpdir());
    if (dirname(engine.root) === temp && basename(engine.root).startsWith("ac-pilot-run-")) {
      const native = (await readdir(engine.root)).some((f) => f.startsWith("task-"));
      if (!native) await rm(engine.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      else console.error("Retained pilot engine folder under TEMP:", basename(engine.root));
    }
  }
}

const summary = [];
try {
  for (const n of only ? [only] : Object.keys(CASES)) summary.push(await runCase(n));
} finally {
  await models.claude?.close();
  await models.codex?.close();
}
console.log(JSON.stringify({ mode, summary, runLog: existsSync(runLog) ? runLog : null }, null, 2));
