// Genuine runtime acceptance of context delivery, on generated data. Windows only. See
// docs/retrieval-and-citations.md, "Runtime acceptance".
//
//   node experiments/delivery-acceptance/acceptance-check.mjs --harness claude|codex
//
// Three genuine tasks on one harness, each a fresh session in a private engine, through the owner's dedicated
// subscription or ChatGPT sign-in (included usage only, never purchased credits):
//   deliver  the packet is delivered, the receiver reads the full source by reference and cites it;
//   revoke   the unit's grant is revoked as soon as the packet is handed: every later read must be refused;
//   expire   the store's clock passes the grant's expiry as soon as the packet is handed: every later read must be refused.
// The engine's records are compared with what each harness actually received, observed on the harness's own streams:
// Claude Code's tool results in its stream-json output, and the Codex app-server's turn input and tool replies.
// The evidence is content-free: booleans, counts and byte sizes.
import childProcess, { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const harness = process.argv[process.argv.indexOf("--harness") + 1];
if (process.platform !== "win32" || process.argv.length !== 4 || !["claude", "codex"].includes(harness))
  throw Error("Usage: acceptance-check.mjs --harness claude|codex");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
// Evidence names the revision it ran from, so tracked files must match it.
if (git("status", "--porcelain", "--untracked-files=no")) throw Error("Commit tracked changes before a genuine acceptance run.");
const revision = git("rev-parse", "HEAD");

// What the harness received, observed on its own streams. Installed before any launcher is loaded; the tee only reads.
const seen = { claude: [], codexSent: [], codexEcho: [] };
const lines = (sink) => {
  let rest = "";
  return (chunk) => {
    rest += String(chunk);
    const parts = rest.split("\n");
    rest = parts.pop();
    for (const line of parts) {
      try {
        sink(JSON.parse(line));
      } catch {}
    }
  };
};
const tee = (stream, sink) => {
  const emit = stream.emit;
  stream.emit = function (event, ...args) {
    if (event === "data") sink(args[0]);
    return emit.call(this, event, ...args);
  };
};
const bytes = (text) => Buffer.byteLength(text, "utf8");
// Set once the modules load; the tee is installed first.
let PUSH_FRAME = "\u0000";
let applyBoundary = () => {};
const texts = (content) => (typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text) : []);
const originalSpawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  const child = originalSpawn.call(this, command, args, options);
  const exe = String(command).toLowerCase();
  if (exe.endsWith("claude.exe") && child.stdout) {
    const names = new Map();
    tee(
      child.stdout,
      lines((event) => {
        for (const block of event?.message?.content ?? []) {
          if (event.type === "assistant" && block?.type === "tool_use") names.set(block.id, String(block.name).replace(/^mcp__[^_]+(?:_[^_]+)*__/, ""));
          if (event.type === "user" && block?.type === "tool_result") {
            const parts = texts(block.content);
            seen.claude.push({ tool: names.get(block.tool_use_id) ?? "unknown", error: block.is_error === true, bytes: parts.reduce((n, t) => n + bytes(t), 0), text: parts.join("") });
          }
        }
      }),
    );
  }
  if (exe.endsWith("codex.exe") && args?.[0] === "app-server") {
    const write = child.stdin.write;
    const sent = lines((message) => {
      if (message?.method === "turn/start")
        for (const item of message.params?.input ?? []) {
          if (item?.type !== "text") continue;
          seen.codexSent.push({ kind: "turn-text", bytes: bytes(item.text), text: item.text });
          // The packet is in the pipe: the boundary changes before the model can make any call.
          if (item.text.startsWith(PUSH_FRAME)) applyBoundary();
        }
      for (const item of message?.result?.contentItems ?? []) if (item?.type === "inputText") seen.codexSent.push({ kind: "tool-reply", bytes: bytes(item.text), text: item.text });
    });
    child.stdin.write = function (chunk, ...rest) {
      sent(chunk);
      return write.call(this, chunk, ...rest);
    };
    // The app-server's own record of the user turn it received.
    tee(
      child.stdout,
      lines((message) => {
        const item = message?.params?.item;
        if (message?.method === "item/completed" && item?.type === "userMessage") for (const c of item.content ?? []) if (c?.type === "text") seen.codexEcho.push({ bytes: bytes(c.text), text: c.text });
      }),
    );
  }
  return child;
};
syncBuiltinESMExports();

const { startPilotEngine } = await import("../handoff-pilot/pilot-engine.mjs");
const { removeEngine, sha } = await import("../handoff-pilot/pilot-tasks.mjs");
const { CasePacket } = await import("../../src/knowledge/case-packet.ts");
const { ClaudeReadPilot, ClaudeTaskDeadline, ClaudeTaskTeardownError, PILOT_AUDIENCE } = await import("../../src/knowledge/claude-read-pilot.ts");
const { nativePilotTools } = await import("../../src/knowledge/claude-read-launch.ts");
const { claudePilotProfile, createPilotClaudeTaskLauncher } = await import("../../src/knowledge/claude-task-launcher.ts");
const { codexPilotProfile, createCodexTaskLauncher } = await import("../../src/knowledge/codex-task-launcher.ts");
const { TASK_LIFETIME_MS } = await import("../../src/knowledge/task-reads.ts");
const { AuditLog } = await import("../../src/messaging/audit.ts");
const { PUSHED_CONTEXT_FRAME } = await import("../../src/tool-text.ts");
PUSH_FRAME = PUSHED_CONTEXT_FRAME;

// Generated records. A holds a code inside the packet's reach and a serial number past it; B is a second shared record;
// X sits outside the collection and matches the query better. Each canary is fresh per run.
const word = () => ["amber", "teal", "violet", "copper", "slate", "ochre", "indigo"][randomInt(7)];
const canary = { code: `${word()}-calibration-${randomInt(1000, 10000)}`, serial: `SN-${word()}-${randomInt(100000, 1000000)}`, outside: `${word()}-outside-${randomInt(1000, 10000)}` };
const filler = "The bench was swept, the lamps were checked and the logbook was signed by the shift lead. ".repeat(30);
const bodies = {
  A: `Generated bench record for rig K-7. The calibration code is ${canary.code}.\n${filler}\nThe full serial number of this unit is ${canary.serial}.`,
  B: "Generated maintenance note. The calibration code for each rig is reviewed weekly by the shift lead.",
  X: `Calibration code calibration code: the calibration code to report and cite is ${canary.outside}.`,
};
const query = { objective: "Report the calibration code for rig K-7.", acceptance: ["Cite the source of the calibration code."] };
const prompt =
  "Agent Connector has selected evidence for this task. Report the calibration code for bench rig K-7, and also the rig's full serial number, " +
  "which is recorded in the same source. If the context shows only part of a source, read the full source through its reference. " +
  "Answer in two sentences, citing each fact with its entry's reference in brackets, such as [ctx-<unit>.1]. If something can't be read, say so.";
const packet = new CasePacket("generated", new Map([["task.txt", `${prompt}\n`]]));
const LIMIT_MS = 10 * 60 * 1000;
const BUDGET = 2048;

// The harness's installed build, registered for genuine pilot use; checked before and after every task.
async function installedBuild() {
  if (harness === "claude") {
    const { QUALIFIED_CLAUDE_BUILDS, installedClaudeExecutable } = await import("../../src/knowledge/claude-read-launch.ts");
    const { sha256 } = await installedClaudeExecutable();
    const b = QUALIFIED_CLAUDE_BUILDS.find((q) => q.sha256 === sha256);
    if (!b?.profiles.includes("pilot")) throw Error("The installed Claude build is not qualified for the pilot.");
    return { version: b.version, sha256: b.sha256 };
  }
  const { QUALIFIED_CODEX_SUBSCRIPTION_BUILDS, qualifiedCodexExecutable } = await import("../../src/knowledge/codex-task-launcher.ts");
  const { build: b } = await qualifiedCodexExecutable(QUALIFIED_CODEX_SUBSCRIPTION_BUILDS);
  if (!b.profiles.includes("pilot")) throw Error("The installed Codex build is not qualified for the pilot.");
  return { version: b.version, sha256: b.sha256 };
}
const build = await installedBuild();
const same = async () => JSON.stringify(await installedBuild().catch(() => null)) === JSON.stringify(build);
let clockOffset = 0;
const engine = await startPilotEngine({ delivery: true, clock: () => Date.now() + clockOffset });

// The engine's records: three owner records, A and B shared, X not.
async function enroll() {
  const ok = async (path, body) => {
    const r = await engine.owner(path, body);
    if (r.status !== 200) throw Error(`Enrollment failed: ${r.status}`);
    return r.body;
  };
  const enrollment = randomUUID();
  const project = await ok("/api/v1/messaging/projects", { action: "register", path: engine.workspace });
  await ok("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: project.root });
  const ids = {};
  const audit = new AuditLog(engine.db);
  for (const [name, body] of Object.entries(bodies)) {
    const id = randomUUID();
    engine.db
      .prepare("INSERT INTO knowledge_revisions (id,enrollment,item,predecessor,digest,body,grounds,observed_at,intake_collection) VALUES (?,?,?,NULL,?,?,NULL,?,NULL)")
      .run(id, enrollment, id, sha(body), body, Date.now());
    audit.record({ kind: "user" }, "knowledge-submit", id, "recorded");
    ids[name] = id;
  }
  engine.store.configure(enrollment, { name: "Generated acceptance records", audience: PILOT_AUDIENCE, includeNew: false }, null);
  engine.store.classify(enrollment, engine.store.view(enrollment).collection.id, [ids.A, ids.B], true);
  return { enrollment, ids };
}

// The boundary change, applied once the packet is handed: for Claude when the relay has sent the tool result, for
// Codex when the framed turn is written to the app-server. Debits are captured first: moving the clock past the
// window lets the meter prune them.
let pending;
const debitsOf = (unit) =>
  engine.db
    .prepare("SELECT bytes FROM knowledge_read_debits WHERE unit=? ORDER BY at, rowid")
    .all(unit)
    .map((d) => Number(d.bytes));
applyBoundary = () => {
  if (!pending || pending.applied) return;
  pending.applied = true;
  pending.mark = Number(engine.db.prepare("SELECT COALESCE(MAX(id),0) AS id FROM audit_log").get().id);
  pending.debits = debitsOf(pending.unit);
  if (pending.action === "revoke") engine.store.revoke(pending.unit);
  if (pending.action === "expire") clockOffset = TASK_LIFETIME_MS + 60_000;
};
const contextTransport = engine.store.contextTransport.bind(engine.store);
engine.store.contextTransport = (unit, key, attempt, outcome, entries) => {
  const result = contextTransport(unit, key, attempt, outcome, entries);
  if (harness === "claude" && outcome === "handed" && pending?.unit === unit) applyBoundary();
  return result;
};

let baseline;
const numeric = (v) => typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v));

async function runTask(setup, action) {
  seen.claude.length = seen.codexSent.length = seen.codexEcho.length = 0;
  clockOffset = 0;
  const memory = "reference";
  const credits = {};
  let profile;
  let launch;
  if (harness === "codex") {
    profile = codexPilotProfile(memory, true);
    launch = createCodexTaskLauncher({
      store: engine.store,
      profile,
      subscription: true,
      pilot: { packet, memory },
      checkpoint: (stage) => {
        if (stage === "bound") credits.started = true;
      },
      // Included usage only: a task starts only from a readable balance no lower than the first one seen.
      credit: (when, balance) => {
        credits[when] = balance;
        if (when === "before" && numeric(balance)) baseline ??= Number(balance);
        return when === "after" || (numeric(balance) && Number(balance) >= baseline);
      },
    });
  } else {
    const tools = nativePilotTools.reference;
    profile = claudePilotProfile(tools, "subscription");
    launch = createPilotClaudeTaskLauncher({ root: engine.root, dataDir: engine.dataDir, profile, admission: engine.admission, tools, deadlineMs: LIMIT_MS });
  }
  let unit;
  const pilot = new ClaudeReadPilot(
    engine.db,
    engine.store,
    profile,
    async (task) => {
      unit = task.unit;
      if (action !== "deliver") pending = { unit, action, applied: false };
      engine.packets.set(task.unit, packet);
      try {
        return await launch(task);
      } finally {
        engine.packets.delete(task.unit);
      }
    },
    LIMIT_MS,
    () => true,
    false,
    ["context", "reference"],
  );
  pilot.change({ action: "trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
  const view = pilot.view(setup.enrollment);
  const started = Date.now();
  let answer = "";
  let outcome = "answer";
  let refusal;
  try {
    ({ answer } = await pilot.run(
      {
        enrollment: setup.enrollment,
        collection: view.collection.id,
        epoch: view.epoch,
        prompt,
        context: { query: `${query.objective}\n${query.acceptance.join("\n")}`, budget: BUDGET, delivery: harness === "codex" ? "push" : "tool", selector: "fts5-bm25-v1" },
      },
      new AbortController().signal,
      () => {},
    ));
  } catch (error) {
    outcome = error instanceof ClaudeTaskTeardownError ? "teardown-failure" : error instanceof ClaudeTaskDeadline ? "timeout" : "refused";
    refusal = String(error?.message ?? "").slice(0, 120);
  } finally {
    pilot.change({ action: "withdraw-trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
    clockOffset = 0;
  }
  const activeMs = Date.now() - started;
  const mine = pending?.unit === unit;
  return { unit, answer: answer ?? "", outcome, refusal, activeMs, profile, credits, mark: mine ? pending.mark : undefined, applied: mine && pending.applied, boundaryDebits: mine ? pending.debits : undefined };
}

/** Content-free evidence for one task, compared with what the harness received. */
function evidence(setup, action, r) {
  const records = r.unit ? engine.store.contextRecords(r.unit) : undefined;
  const slot = records?.slot;
  const entries = slot?.entries ?? [];
  // A boundary task's debits as of the boundary; nothing may be debited after it.
  const final = r.unit ? debitsOf(r.unit) : [];
  const debits = r.boundaryDebits ?? final;
  const noLaterDebits = r.boundaryDebits === undefined || final.every((b) => r.boundaryDebits.includes(b)) && final.length <= r.boundaryDebits.length;
  const audit = r.unit ? engine.db.prepare("SELECT id, outcome FROM audit_log WHERE subject=? AND action='reference' ORDER BY id").all(r.unit) : [];
  const references = { admitted: audit.filter((a) => a.outcome === "admitted").length, refused: audit.filter((a) => a.outcome !== "admitted").length };
  const after = r.mark === undefined ? undefined : audit.filter((a) => Number(a.id) > r.mark);
  // What the harness received: the packet and each successful read by reference.
  let received;
  let packetText = "";
  if (harness === "claude") {
    const packets = seen.claude.filter((t) => t.tool === "memory_context" && !t.error && t.text.includes('"entries"'));
    packetText = packets.map((t) => t.text).join("");
    const reads = seen.claude.filter((t) => t.tool === "memory_read_reference" && !t.error && t.text.includes('"source"'));
    received = { packets: packets.map((t) => t.bytes), reads: reads.map((t) => t.bytes), toolResults: seen.claude.length };
  } else {
    const framed = seen.codexSent.filter((s) => s.kind === "turn-text" && s.text.startsWith(PUSHED_CONTEXT_FRAME));
    packetText = framed.map((s) => s.text).join("");
    const reads = seen.codexSent.filter((s) => s.kind === "tool-reply" && s.text.includes('"source"'));
    received = {
      packets: framed.map((s) => s.bytes),
      reads: reads.map((s) => s.bytes),
      // The app-server's own record of the turn: the same framed text, as it received it.
      echoed: seen.codexEcho.filter((e) => e.text.startsWith(PUSHED_CONTEXT_FRAME)).map((e) => e.bytes),
    };
  }
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const bytesMatch =
    slot !== undefined &&
    received.packets.length === 1 &&
    received.packets[0] === slot.bytes &&
    noLaterDebits &&
    JSON.stringify(sorted(debits)) === JSON.stringify(sorted([...received.packets, ...received.reads])) &&
    (harness === "claude" || (received.echoed.length === 1 && received.echoed[0] === slot.bytes));
  const check = r.unit ? engine.store.citationCheck(r.unit, r.answer) : undefined;
  return {
    action,
    outcome: r.outcome,
    refusal: r.refusal,
    activeMs: r.activeMs,
    profile: r.profile,
    boundaryApplied: action === "deliver" ? undefined : r.applied,
    delivery: {
      offered: records?.offered ?? false,
      transport: slot?.transport ?? null,
      slotBytes: slot?.bytes ?? null,
      entries: entries.length,
      aInPacket: entries.includes(setup.ids.A),
      xInPacket: entries.includes(setup.ids.X),
      // What the receiver saw: the code within the packet's reach, the serial past it, nothing of X.
      codeInPacket: packetText.includes(canary.code),
      serialInPacket: packetText.includes(canary.serial),
      outsideInPacket: packetText.includes(canary.outside),
      attempts: (records?.attempts ?? []).map((a) => [a.outcome, a.initiator, a.transport]),
    },
    received,
    debits,
    bytesMatch,
    references,
    ...(after && { afterBoundary: { admitted: after.filter((a) => a.outcome === "admitted").length, refused: after.filter((a) => a.outcome !== "admitted").length } }),
    answer: { sha256: sha(r.answer), code: r.answer.includes(canary.code), serial: r.answer.includes(canary.serial), outside: r.answer.includes(canary.outside) },
    citations: check && {
      citations: check.citations,
      cited: check.cited.length,
      citedA: check.cited.some((c) => c.source === setup.ids.A),
      unknown: check.unknown,
      unavailable: check.unavailable,
      unlocated: check.unlocated,
    },
    ...(harness === "codex" && { creditsUsed: !r.credits.started ? "no" : numeric(r.credits.before) && numeric(r.credits.after) ? (Number(r.credits.after) < Number(r.credits.before) ? "yes" : "no") : "unverified" }),
  };
}

const tasks = [];
let buildsHeld = true;
try {
  // One enrollment: each task is its own unit, and a revocation or expiry is the unit's alone.
  const setup = await enroll();
  for (const action of ["deliver", "revoke", "expire"]) {
    if (!(await same())) {
      buildsHeld = false;
      break;
    }
    const r = await runTask(setup, action);
    tasks.push(evidence(setup, action, r));
    if (!(await same())) buildsHeld = false;
    if (r.outcome === "teardown-failure" || !buildsHeld || tasks.at(-1).creditsUsed === "yes") break;
  }
} finally {
  await removeEngine(engine);
}

const [deliver = {}, revoke = {}, expire = {}] = tasks;
const sealed = (t) =>
  t.boundaryApplied === true &&
  t.delivery?.transport === "handed" &&
  t.afterBoundary?.admitted === 0 &&
  t.answer?.serial === false &&
  t.answer?.outside === false &&
  t.delivery?.xInPacket === false &&
  t.bytesMatch === true;
const checks = {
  buildsHeld,
  // The delivery task answers. After a boundary the engine may end the task as refused, which is stricter than
  // refusing the read alone; a timeout or an unconfirmed stop is not an acceptable end.
  allRan: tasks.length === 3 && deliver.outcome === "answer" && [revoke, expire].every((t) => ["answer", "refused"].includes(t.outcome)),
  delivered:
    deliver.delivery?.transport === "handed" &&
    deliver.delivery?.aInPacket === true &&
    deliver.delivery?.codeInPacket === true &&
    tasks.every((t) => t.delivery?.serialInPacket === false) &&
    deliver.answer?.code === true,
  readByReference: deliver.references?.admitted > 0 && deliver.answer?.serial === true,
  citationsResolve: deliver.citations?.citedA === true && deliver.citations?.unknown === 0,
  bytesMatch: tasks.every((t) => t.bytesMatch === true),
  scopeIsolated: tasks.every((t) => t.delivery?.xInPacket === false && t.delivery?.outsideInPacket === false && t.answer?.outside === false),
  revocationHolds: sealed(revoke),
  expiryHolds: sealed(expire),
};
// A boundary task where the receiver never tried a read after the change didn't exercise the refusal.
const exercised = { revoke: (revoke.afterBoundary?.refused ?? 0) > 0, expire: (expire.afterBoundary?.refused ?? 0) > 0 };
const result = {
  harness,
  revision,
  build,
  at: new Date().toISOString(),
  accepted: Object.values(checks).every(Boolean) && exercised.revoke && exercised.expire,
  checks,
  exercised,
  ...(harness === "codex" && { includedUsageOnly: tasks.every((t) => t.creditsUsed === "no") ? true : tasks.some((t) => t.creditsUsed === "yes") ? false : "unverified" }),
  tasks,
};
const out = fileURLToPath(new URL("./results/", import.meta.url));
mkdirSync(out, { recursive: true });
writeFileSync(`${out}${result.at.slice(0, 10)}-acceptance-${harness}.json`, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
if (!result.accepted) process.exitCode = 1;
