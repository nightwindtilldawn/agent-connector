// Shared by the pilot runner and the genuine pilot smoke: one isolated task per role, and source enrollment.
import { createHash, randomUUID } from "node:crypto";
import { readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { DERIVED_LIMIT } from "./pilot-validate.mjs";

const { ClaudeReadPilot, ClaudeTaskDeadline, ClaudeTaskTeardownError, PILOT_AUDIENCE } = await import("../../src/knowledge/claude-read-pilot.ts");
const { nativePilotTools } = await import("../../src/knowledge/claude-read-launch.ts");
const { claudePilotProfile, createPilotClaudeTaskLauncher } = await import("../../src/knowledge/claude-task-launcher.ts");
const { codexPilotProfile, createCodexTaskLauncher } = await import("../../src/knowledge/codex-task-launcher.ts");
const { AuditLog } = await import("../../src/messaging/audit.ts");

export const sha = (text) => createHash("sha256").update(text).digest("hex");
/** Memory chunks stay under the 4,000-character owner record limit, with room for the file label. */
export const CHUNK = 3500;
/** Which memory tools each role gets. Every role also has the case-file tools. */
export const ROLE_MEMORY = Object.freeze({ A: "none", B: "none", C: "read", "prepare-B": "none", "prepare-C": "observe" });

/** Each role's exact memory operations, granted by the engine and checked on every call. */
export const ROLE_OPERATIONS = Object.freeze({ none: [], read: ["search", "read"], observe: ["search", "read", "propose"] });

/**
 * `genuine` uses the owner's dedicated subscriptions; otherwise `models` holds the scripted loopback endpoints and the
 * role is appended to the prompt for the script. `credits` is the owner's explicit approval of purchased Codex credits.
 * `launchers` replaces the launchers in tests. Records are content-free apart from the returned answer.
 */
export function pilotTasks({ genuine, models, credits: codexCredits = false, launchers = {} }) {
  /** One isolated task on one harness, through ClaudeReadPilot so the unit, grant, trust and audit are the engine's own. */
  async function runTask(engine, harness, role, packet, prompt, limitMs, setup) {
    const memory = ROLE_MEMORY[role];
    const counts = {};
    const count = (name) => (counts[name] = (counts[name] ?? 0) + 1);
    let profile;
    let launch;
    const credits = {};
    const billed = genuine && harness === "codex";
    if (harness === "codex") {
      profile = codexPilotProfile(memory, genuine);
      launch = (launchers.codex ?? createCodexTaskLauncher)({
        store: engine.store,
        profile,
        ...(genuine ? { subscription: true, ...(codexCredits && { credits: true }) } : { modelUrl: models.codex.url }),
        pilot: { packet, memory },
        // Memory calls are counted from the audit below, for both harnesses alike.
        checkpoint: (stage) => {
          if (stage === "bound") credits.started = true;
          if (stage.startsWith("call:case_")) count(stage.slice(5));
        },
        credit: (when, balance) => {
          credits[when] = balance;
          // Included usage only: a task starts only from a readable balance no lower than the first one seen.
          return when === "after" || codexCredits || (numeric(balance) && (baseline === undefined || Number(balance) >= baseline));
        },
      });
    } else {
      const tools = nativePilotTools[memory];
      profile = claudePilotProfile(tools, genuine ? "subscription" : "loopback");
      launch = (launchers.claude ?? createPilotClaudeTaskLauncher)({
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
    const pilot = new ClaudeReadPilot(
      engine.db,
      engine.store,
      profile,
      async (task) => {
        unit = task.unit;
        engine.packets.set(task.unit, packet);
        try {
          return await launch(task);
        } finally {
          engine.packets.delete(task.unit);
        }
      },
      limitMs,
      () => true,
      memory === "observe",
      ROLE_OPERATIONS[memory],
    );
    pilot.change({ action: "trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
    const view = pilot.view(setup.enrollment);
    const text = genuine ? prompt : `${prompt}\n[rehearsal role: ${role}]`;
    const started = Date.now();
    let answer = null;
    let outcome = "answer";
    let refusal;
    try {
      ({ answer } = await pilot.run(
        { enrollment: setup.enrollment, collection: view.collection.id, epoch: view.epoch, prompt: text, observe: memory === "observe" },
        new AbortController().signal,
        () => {},
      ));
    } catch (error) {
      // An unconfirmed process stop is fatal at any time; launchers report it ahead of every other failure. A timeout
      // is only the engine's own deadline after a confirmed teardown; a refusal near the deadline stays a refusal.
      outcome = error instanceof ClaudeTaskTeardownError ? "teardown-failure" : error instanceof ClaudeTaskDeadline ? "timeout" : "refused";
      // The refusal messages are fixed, content-free strings.
      refusal = String(error?.message ?? "").slice(0, 120);
    } finally {
      pilot.change({ action: "withdraw-trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
    }
    const ended = Date.now();
    // Content-free: memory calls by name, and by audited outcome, so a refused mark can be diagnosed afterwards.
    const memoryOutcomes = {};
    if (unit)
      for (const { action, outcome: result, n } of engine.db
        .prepare("SELECT action, outcome, COUNT(*) AS n FROM audit_log WHERE subject=? AND action IN ('search','read','propose') GROUP BY action, outcome")
        .all(unit)) {
        counts[`memory_${action}`] = (counts[`memory_${action}`] ?? 0) + Number(n);
        memoryOutcomes[`${action}:${result}`] = Number(n);
      }
    if (harness === "claude") for (const [name, n] of Object.entries(engine.caseCalls.get(unit) ?? {})) counts[name] = n;
    const billing = billed ? creditFacts(credits) : undefined;
    return {
      unit,
      answer,
      outcome,
      refusal,
      started,
      ended,
      activeMs: ended - started,
      toolCalls: counts,
      memoryOutcomes,
      ...(engine.memoryCalls?.has(unit) && { memoryCalls: engine.memoryCalls.get(unit) }),
      profile,
      promptSha256: sha(prompt),
      ...(billing && { credits: billing, creditsStop: !codexCredits && billing.used !== "no" }),
    };
  }
  /** The first readable balance; included-only tasks never start below it. */
  let baseline;
  /** Facts only: whether this task's turn drew on credits, as far as the balances show. Approval is recorded apart. */
  function creditFacts({ before, after, started }) {
    if (numeric(before)) baseline ??= Number(before);
    // Refused before the account was read, or before any turn: nothing ran.
    const used =
      before === undefined || !started
        ? "no"
        : !numeric(before) || !numeric(after)
          ? "unverified"
          : Number(after) < Number(before) || Number(before) < baseline
            ? "yes"
            : "no";
    return { approved: codexCredits, used, before: before ?? null, after: after ?? null };
  }
  return { runTask };
}
const numeric = (v) => typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v));

/** Raised after logging a task that must stop the whole run. The coordinator reports it to the owner. */
export class PilotStopped extends Error {}

/** Whether a case's error ends the command unsuccessfully: any error in a diagnosis, or a stop in any run. */
export const endsRun = (error, { diagnose = false } = {}) => diagnose || error instanceof PilotStopped;

/** A task that must stop the whole run: an unconfirmed process stop, unverified credits or a changed build. */
function stopIfFatal(entry) {
  if (entry.outcome === "teardown-failure") throw new PilotStopped(`The ${entry.role} task's process could not be confirmed stopped. The run stopped.`);
  if (entry.creditsStop) throw new PilotStopped(`Codex credit balance unverified or lower after the ${entry.role} task. The run stopped.`);
  if (entry.buildChanged) throw new PilotStopped(`A harness build changed during the ${entry.role} task. The run stopped.`);
}

/**
 * One unscored condition C preparation by the case's frozen preparer, with the frozen prompt and limit. `write`
 * receives only content-free facts; the answer and marked spans are discarded. A confirmed timeout is an ordinary
 * diagnostic outcome. The record is written first, then the same fatal conditions as a measured case stop the run.
 */
export async function diagnosePrepare({ engine, packet, frozen, setup, runTask, prompts, limits, n, write, spans = markedSpans }) {
  const harness = frozen.receiver === "codex" ? "claude" : "codex";
  const r = await runTask(engine, harness, "prepare-C", packet, prompts.prepareC, limits.prepare, setup);
  const marked = spans(engine, setup.enrollment);
  const record = {
    diagnostic: "prepare-C",
    role: "prepare-C",
    scored: false,
    case: Number(n),
    harness,
    revision: r.revision,
    builds: r.builds,
    outcome: r.outcome,
    refusal: r.refusal,
    activeMs: r.activeMs,
    toolCalls: r.toolCalls,
    memoryOutcomes: r.memoryOutcomes,
    memoryCalls: r.memoryCalls ?? [],
    candidates: marked.candidates,
    derivedContextBytes: marked.derivedContextBytes,
    records: setup.records,
    ...(r.credits && { creditsUsed: r.credits.used }),
    ...(r.creditsStop && { creditsStop: true }),
    ...(r.buildChanged && { buildChanged: true }),
  };
  // A fatal condition stops the run even if the record can't be saved; otherwise a failed save fails the diagnosis.
  try {
    write(record);
  } finally {
    stopIfFatal(record);
  }
  return record;
}

/**
 * One case in the frozen order: the other harness prepares B's handoff and C's marked spans, then the receiver runs
 * each condition. `log` records each task before the next starts. A refused task aborts the case; a teardown failure
 * or unverified credits stop the run. C never runs on marked spans over the byte limit.
 */
export async function runCaseSequence({ engine, packet, frozen, setup, runTask, log, prompts, limits, n }) {
  const receiver = frozen.receiver;
  const preparer = receiver === "codex" ? "claude" : "codex";
  const check = (entry) => {
    log(entry);
    stopIfFatal(entry);
    if (entry.outcome === "refused") throw Error(`Case ${n} aborted: the ${entry.role} task was refused (${entry.refusal}).`);
  };
  const prepB = await runTask(engine, preparer, "prepare-B", packet, prompts.prepareB, limits.prepare, setup);
  const { handoff, withinLimit } = boundedHandoff(prepB.outcome === "answer" ? prepB.answer : "");
  check({ role: "prepare-B", harness: preparer, ...prepB, handoff, handoffSha256: sha(handoff), handoffBytes: Buffer.byteLength(handoff), withinLimit });
  if (!withinLimit || prepB.outcome !== "answer" || !handoff.trim()) throw Error(`Case ${n} aborted: the handoff is blank, missing or over ${DERIVED_LIMIT} bytes.`);
  const prepC = await runTask(engine, preparer, "prepare-C", packet, prompts.prepareC, limits.prepare, setup);
  const spans = markedSpans(engine, setup.enrollment);
  check({ role: "prepare-C", harness: preparer, ...prepC, ...spans });
  if (prepC.outcome !== "answer" || spans.derivedContextBytes > DERIVED_LIMIT)
    throw Error(`Case ${n} aborted: condition C's marked spans are missing or over ${DERIVED_LIMIT} bytes.`);
  for (const condition of frozen.order) {
    const p = condition === "B" ? packet.withHandoff(handoff) : packet;
    const result = await runTask(engine, receiver, condition, p, prompts[`receive${condition}`], limits.receive, setup);
    check({ role: "receive", condition, harness: receiver, sender: preparer, ...result });
  }
}

/** Enrolls every packet file as owner records of at most CHUNK characters, each labelled with its file and position. */
export async function enrollSources(engine, packet) {
  const ok = async (path, body) => {
    const r = await engine.owner(path, body);
    if (r.status !== 200) throw Error(`Pilot enrollment failed: ${r.status}`);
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

/** The candidates marked in this enrollment, and the UTF-8 bytes of their spans: the derived context condition C adds. */
export function markedSpans(engine, enrollment) {
  const rows = engine.db
    .prepare(
      "SELECT c.span_start AS start, c.span_end AS end, r.body FROM knowledge_candidates c JOIN knowledge_revisions r ON r.id=c.revision WHERE c.enrollment=?",
    )
    .all(enrollment);
  const bytes = rows.reduce((sum, r) => sum + Buffer.byteLength(Array.from(r.body ?? "").slice(r.start, r.end).join(""), "utf8"), 0);
  return { candidates: rows.length, derivedContextBytes: bytes };
}

/** The handoff limited to 4 KiB on a character boundary, and whether the preparer kept within it. */
export function boundedHandoff(answer) {
  const text = answer ?? "";
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, "utf8") > DERIVED_LIMIT) break;
    out += ch;
  }
  return { handoff: out, withinLimit: out === text };
}

/** Removes the engine folder unless a native task folder inside it could not be confirmed removed. */
export async function removeEngine(engine) {
  await engine.close();
  const temp = await realpath(tmpdir());
  if (dirname(engine.root) !== temp || !basename(engine.root).startsWith("ac-pilot-run-")) return;
  if ((await readdir(engine.root)).some((f) => f.startsWith("task-"))) console.error("Retained pilot engine folder under TEMP:", basename(engine.root));
  else await rm(engine.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/**
 * The installed Claude and Codex builds, by version and digest. Each must be registered; a measured run also needs
 * both to list observations and, unless it is the pilot smoke qualifying a build, the pilot capability.
 */
export async function harnessBuilds(genuine, { requirePilot = genuine } = {}) {
  const { QUALIFIED_CLAUDE_BUILDS, installedClaudeExecutable } = await import("../../src/knowledge/claude-read-launch.ts");
  const { QUALIFIED_CODEX_BUILDS, QUALIFIED_CODEX_SUBSCRIPTION_BUILDS, qualifiedCodexExecutable } = await import("../../src/knowledge/codex-task-launcher.ts");
  const { sha256 } = await installedClaudeExecutable();
  const claude = QUALIFIED_CLAUDE_BUILDS.find((b) => b.sha256 === sha256);
  const { build: codex } = await qualifiedCodexExecutable(genuine ? QUALIFIED_CODEX_SUBSCRIPTION_BUILDS : QUALIFIED_CODEX_BUILDS);
  if (!claude) throw new PilotStopped("The installed Claude build is not registered.");
  if (genuine && ![claude, codex].every((b) => b.profiles.includes("observe") && (!requirePilot || b.profiles.includes("pilot"))))
    throw new PilotStopped("An installed build is not qualified for the pilot.");
  return { claude: { version: claude.version, sha256: claude.sha256 }, codex: { version: codex.version, sha256: codex.sha256 } };
}
