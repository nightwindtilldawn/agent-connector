// Shared by the pilot runner and the genuine pilot smoke: one isolated task per role, and source enrollment.
import { createHash, randomUUID } from "node:crypto";
import { readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";

const { ClaudeReadPilot, PILOT_AUDIENCE } = await import("../../src/knowledge/claude-read-pilot.ts");
const { nativePilotTools } = await import("../../src/knowledge/claude-read-launch.ts");
const { claudePilotProfile, createPilotClaudeTaskLauncher } = await import("../../src/knowledge/claude-task-launcher.ts");
const { codexPilotProfile, createCodexTaskLauncher } = await import("../../src/knowledge/codex-task-launcher.ts");
const { AuditLog } = await import("../../src/messaging/audit.ts");

export const sha = (text) => createHash("sha256").update(text).digest("hex");
/** Memory chunks stay under the 4,000-character owner record limit, with room for the file label. */
export const CHUNK = 3500;
/** Which memory tools each role gets. Every role also has the case-file tools. */
export const ROLE_MEMORY = Object.freeze({ A: "none", B: "none", C: "read", "prepare-B": "none", "prepare-C": "observe" });

/**
 * `genuine` uses the owner's dedicated subscriptions; otherwise `models` holds the scripted loopback endpoints and the
 * role is appended to the prompt for the script. Records are content-free apart from the returned answer.
 */
export function pilotTasks({ genuine, models, credits: codexCredits = false }) {
  /** One isolated task on one harness, through ClaudeReadPilot so the unit, grant, trust and audit are the engine's own. */
  async function runTask(engine, harness, role, packet, prompt, limitMs, setup) {
    const memory = ROLE_MEMORY[role];
    const counts = {};
    const count = (name) => (counts[name] = (counts[name] ?? 0) + 1);
    let profile;
    let launch;
    const credits = {};
    if (harness === "codex") {
      profile = codexPilotProfile(memory, genuine);
      launch = createCodexTaskLauncher({
        store: engine.store,
        profile,
        ...(genuine ? { subscription: true, ...(codexCredits && { credits: true }) } : { modelUrl: models.codex.url }),
        pilot: { packet, memory },
        // Memory calls are counted from the audit below, for both harnesses alike.
        checkpoint: (stage) => stage.startsWith("call:case_") && count(stage.slice(5)),
        credit: (when, balance) => (credits[when] = balance),
      });
    } else {
      const tools = nativePilotTools[memory];
      profile = claudePilotProfile(tools, genuine ? "subscription" : "loopback");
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
      outcome = Date.now() - started >= limitMs - 2000 ? "timeout" : "refused";
      // The refusal messages are fixed, content-free strings.
      refusal = String(error?.message ?? "").slice(0, 120);
    } finally {
      pilot.change({ action: "withdraw-trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
    }
    const ended = Date.now();
    if (unit)
      for (const { action, n } of engine.db
        .prepare("SELECT action, COUNT(*) AS n FROM audit_log WHERE subject=? AND action IN ('search','read','propose') GROUP BY action")
        .all(unit))
        counts[`memory_${action}`] = Number(n);
    if (harness === "claude") for (const [name, n] of Object.entries(engine.caseCalls.get(unit) ?? {})) counts[name] = n;
    return {
      unit,
      answer,
      outcome,
      refusal,
      started,
      ended,
      activeMs: ended - started,
      toolCalls: counts,
      profile,
      promptSha256: sha(prompt),
      ...(genuine && harness === "codex" && { creditBalance: credits, creditsChanged: creditsChanged(credits) }),
    };
  }
  /**
   * The owner approved included usage only. The first balance read is the baseline. A task that lowers it, or leaves
   * no readable balance once it ran on the plan, is flagged; the runner logs it and stops before another task starts.
   */
  let baseline;
  function creditsChanged({ before, after }) {
    // With the owner's credits approval, the balance is recorded, and the launcher refuses once credits run out.
    if (codexCredits || before === undefined) return false; // Refused before the account was read: nothing ran on the plan.
    baseline ??= before;
    const lower = (v) => v == null || baseline == null || !(Number(v) >= Number(baseline));
    return lower(before) || (after !== undefined && lower(after));
  }
  return { runTask };
}

/** Raised after logging a flagged task. The coordinator reports it to the owner. */
export class CreditsChanged extends Error {
  constructor(balance) {
    super(`Codex purchased-credit balance unverified or lower (${JSON.stringify(balance)}). The pilot stopped.`);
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
    if (Buffer.byteLength(out + ch, "utf8") > 4096) break;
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
