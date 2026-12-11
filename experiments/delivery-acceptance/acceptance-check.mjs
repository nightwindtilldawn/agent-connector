// Genuine runtime acceptance of context delivery, on generated data. Windows only. See
// docs/retrieval-and-citations.md, "Runtime acceptance".
//
//   node experiments/delivery-acceptance/acceptance-check.mjs --harness claude|codex
//
// Three genuine tasks on one harness, each a fresh session in a private engine, through the owner's dedicated
// subscription or ChatGPT sign-in (verified included usage only, never purchased credits):
//   deliver  the packet is delivered, the receiver reads A in full by reference and cites it;
//   revoke   the unit's grant is revoked once the packet is handed: every later read must be refused;
//   expire   the store's clock passes the grant's lifetime once the packet is handed, while the receiver is still
//            running and bound: every later read must be refused.
// What each harness received and said is observed on its own streams: Claude Code's stream-json output, and the Codex
// app-server's requests, replies and notifications. It is compared with the engine's slot, debits and audit, and with
// the generated records. The evidence is content-free: booleans, counts, sizes, fixed codes and an answer digest.
import childProcess, { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const harness = process.argv[process.argv.indexOf("--harness") + 1];
if (process.platform !== "win32" || process.argv.length !== 4 || !["claude", "codex"].includes(harness))
  throw Error("Usage: acceptance-check.mjs --harness claude|codex");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
// Evidence names the revision it ran from, so tracked files must match it.
if (git("status", "--porcelain", "--untracked-files=no")) throw Error("Commit tracked changes before a genuine acceptance run.");
const revision = git("rev-parse", "HEAD");

// ---- Observation of the harness's own streams. Installed before any launcher loads; it only reads. ----

/** One task's observations, in order. `seq` orders them against the boundary. */
let obs;
let seq = 0;
const resetObservations = () => {
  obs = { events: [], assistant: [], completed: false, sentFrames: [], echoedFrames: [], malformed: 0 };
};
resetObservations();
const bytes = (text) => Buffer.byteLength(text, "utf8");
/** Whole lines from a stream's chunks, decoded as UTF-8 across chunk boundaries. Unparseable lines are counted. */
const lineReader = (sink) => {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  const take = (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      obs.malformed++;
      return;
    }
    try {
      sink(message);
    } catch {
      obs.malformed++;
    }
  };
  const read = (chunk) => {
    rest += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const parts = rest.split("\n");
    rest = parts.pop();
    for (const line of parts) take(line);
  };
  /** At the end of the stream: any incomplete character or unterminated record is still checked. */
  read.end = () => {
    rest += decoder.end();
    take(rest);
    rest = "";
  };
  return read;
};
const tee = (stream, sink) => {
  const emit = stream.emit;
  stream.emit = function (event, ...args) {
    if (event === "data") sink(args[0]);
    return emit.call(this, event, ...args);
  };
};
const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((c) => c?.type === "text")
          .map((c) => c.text)
          .join("")
      : "";
const toolName = (name) => String(name).split("__").at(-1);
// Set once the modules load.
let PUSH_FRAME;

const originalSpawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  const child = originalSpawn.call(this, command, args, options);
  const exe = String(command).toLowerCase();
  if (exe.endsWith("claude.exe") && child.stdout) {
    const reader = lineReader((event) => {
        if (event.type === "result") {
          obs.completed = event.subtype === "success";
          if (typeof event.result === "string") obs.assistant.push(event.result);
        }
        for (const block of event?.message?.content ?? []) {
          if (event.type === "assistant" && block?.type === "text") obs.assistant.push(String(block.text));
          if (event.type === "assistant" && block?.type === "tool_use")
            obs.events.push({ seq: ++seq, kind: "call", id: block.id, tool: toolName(block.name), ref: block.input?.ref });
          if (event.type === "user" && block?.type === "tool_result")
            obs.events.push({ seq: ++seq, kind: "reply", id: block.tool_use_id, error: block.is_error === true, text: textOf(block.content) });
        }
      });
    tee(child.stdout, reader);
    child.stdout.once("end", reader.end);
  }
  if (exe.endsWith("codex.exe") && args?.[0] === "app-server") {
    const write = child.stdin.write;
    const sent = lineReader((message) => {
      if (message?.method === "turn/start")
        for (const item of message.params?.input ?? []) if (item?.type === "text" && item.text.startsWith(PUSH_FRAME)) obs.sentFrames.push(item.text);
      if (message?.id !== undefined && message.result?.contentItems)
        obs.events.push({
          seq: ++seq,
          kind: "reply",
          id: message.id,
          error: message.result.success !== true,
          text: message.result.contentItems
            .filter((c) => c?.type === "inputText")
            .map((c) => c.text)
            .join(""),
        });
    });
    child.stdin.write = function (chunk, ...rest) {
      const result = write.call(this, chunk, ...rest);
      sent(chunk);
      return result;
    };
    child.once("close", sent.end);
    const reader = lineReader((message) => {
        if (message?.method === "item/tool/call")
          obs.events.push({ seq: ++seq, kind: "call", id: message.id, tool: message.params?.tool, ref: message.params?.arguments?.ref });
        const item = message?.params?.item;
        if (message?.method === "item/completed" && item?.type === "userMessage")
          for (const c of item.content ?? []) if (c?.type === "text" && c.text.startsWith(PUSH_FRAME)) obs.echoedFrames.push(c.text);
        if (message?.method === "item/completed" && item?.type === "agentMessage") obs.assistant.push(String(item.text));
        if (message?.method === "turn/completed") {
          obs.completed = message.params?.turn?.status === "completed";
          // The final item list can carry messages that were never announced; the launcher accepts them.
          for (const i of message.params?.turn?.items ?? []) if (i?.type === "agentMessage") obs.assistant.push(String(i.text));
        }
      });
    tee(child.stdout, reader);
    child.stdout.once("end", reader.end);
  }
  return child;
};
syncBuiltinESMExports();

const { startPilotEngine } = await import("../handoff-pilot/pilot-engine.mjs");
const { removeEngine, sha } = await import("../handoff-pilot/pilot-tasks.mjs");
const { CasePacket } = await import("../../src/knowledge/case-packet.ts");
const { ClaudeReadPilot, ClaudeTaskDeadline, ClaudeTaskGrantEnded, ClaudeTaskTeardownError, PILOT_AUDIENCE } = await import(
  "../../src/knowledge/claude-read-pilot.ts"
);
const { nativePilotTools } = await import("../../src/knowledge/claude-read-launch.ts");
const { claudePilotProfile, createPilotClaudeTaskLauncher } = await import("../../src/knowledge/claude-task-launcher.ts");
const { codexPilotProfile, createCodexTaskLauncher } = await import("../../src/knowledge/codex-task-launcher.ts");
const { TASK_LIFETIME_MS } = await import("../../src/knowledge/task-reads.ts");
const { AuditLog } = await import("../../src/messaging/audit.ts");
const { PUSHED_CONTEXT_FRAME, toolResultText } = await import("../../src/tool-text.ts");
PUSH_FRAME = PUSHED_CONTEXT_FRAME;

// ---- Generated records, fresh per run. ----
// A has an older revision A0, so A's current revision id differs from its item id and a swapped mapping shows. A holds
// a code within the packet's reach and a serial number past it; A0's old code must never be delivered. B is a second
// shared record. X is unshared and matches the query best.
const word = () => ["amber", "teal", "violet", "copper", "slate", "ochre", "indigo"][randomInt(7)];
const canary = {
  code: `${word()}-calibration-${randomInt(1000, 10000)}`,
  serial: `SN-${word()}-${randomInt(100000, 1000000)}`,
  old: `${word()}-superseded-${randomInt(1000, 10000)}`,
  outside: `${word()}-outside-${randomInt(1000, 10000)}`,
};
const filler = "The bench was swept, the lamps were checked and the logbook was signed by the shift lead. ".repeat(30);
const bodies = {
  A0: `Generated bench record for rig K-7, superseded. The calibration code was ${canary.old}.`,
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

// ---- The harness's build, registered for genuine pilot use; checked before the engine starts and around each task. ----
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

async function enroll() {
  const ok = async (path, body) => {
    const r = await engine.owner(path, body);
    if (r.status !== 200) throw Error(`Enrollment failed: ${r.status}`);
    return r.body;
  };
  const enrollment = randomUUID();
  const project = await ok("/api/v1/messaging/projects", { action: "register", path: engine.workspace });
  await ok("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: project.root });
  const audit = new AuditLog(engine.db);
  const insert = engine.db.prepare(
    "INSERT INTO knowledge_revisions (id,enrollment,item,predecessor,digest,body,grounds,observed_at,intake_collection) VALUES (?,?,?,?,?,?,NULL,?,NULL)",
  );
  const rev = {};
  const item = {};
  for (const name of ["A0", "A", "B", "X"]) {
    const id = randomUUID();
    item[name] = name === "A" ? item.A0 : id;
    insert.run(id, enrollment, item[name], name === "A" ? rev.A0 : null, sha(bodies[name]), bodies[name], Date.now());
    audit.record({ kind: "user" }, "knowledge-submit", id, "recorded");
    rev[name] = id;
  }
  engine.store.configure(enrollment, { name: "Generated acceptance records", audience: PILOT_AUDIENCE, includeNew: false }, null);
  engine.store.classify(enrollment, engine.store.view(enrollment).collection.id, [item.A, item.B], true);
  return { enrollment, rev, item, digest: { A: sha(bodies.A), B: sha(bodies.B) } };
}

// ---- The boundary: applied when the engine records the packet as handed. For Claude, that is when the engine's HTTP
// response carrying the tool result has finished on its way to the relay; for Codex, when the app-server has accepted
// the turn carrying the pushed frame. Debits are captured first: moving the clock past the window lets the meter prune
// them. ----
let pending;
const debitsOf = (unit) =>
  Object.fromEntries(
    engine.db
      .prepare("SELECT request, bytes FROM knowledge_read_debits WHERE unit=?")
      .all(unit)
      .map((d) => [d.request, Number(d.bytes)]),
  );
const auditMark = () => Number(engine.db.prepare("SELECT COALESCE(MAX(id),0) AS id FROM audit_log").get().id);
const contextTransport = engine.store.contextTransport.bind(engine.store);
engine.store.contextTransport = (unit, key, attempt, outcome, entries) => {
  const result = contextTransport(unit, key, attempt, outcome, entries);
  if (outcome === "handed" && pending && pending.unit === unit && !pending.applied) {
    const mark = auditMark();
    const debits = debitsOf(unit);
    // The grant's deadline, read while it is live. Afterwards nothing here consults the grant: the receiver's own read is
    // the first operation to meet the boundary.
    const expiresAt = engine.store.view(pending.enrollment).units.find((u) => u.unit === unit)?.expiresAt;
    let ended;
    if (pending.action === "revoke") {
      engine.store.revoke(unit);
      ended = !!engine.db.prepare("SELECT 1 FROM knowledge_read_units WHERE unit=? AND revoked=1").get(unit);
    } else {
      clockOffset = TASK_LIFETIME_MS + 60_000;
      ended = expiresAt !== undefined && Date.now() + clockOffset >= expiresAt;
    }
    Object.assign(pending, { applied: true, mark, debits, seq: ++seq, ended });
  }
  return result;
};

// Each read by reference as the store saw it, with its request key: to tie each disclosure to its own charge.
const storeReads = [];
const readReference = engine.store.readReference.bind(engine.store);
engine.store.readReference = (caller, ref, requestId, current) => {
  const result = readReference(caller, ref, requestId, current);
  storeReads.push({ unit: caller?.unit, ref, requestId, bytes: result ? bytes(toolResultText(result)) : null });
  return result;
};
/** The exact text each harness receives for a refused memory call. */
const REFUSAL = { claude: "null", codex: JSON.stringify({ error: "Memory is unavailable for this call." }) };

let baseline;
const numeric = (v) => typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v));

async function runTask(setup, action) {
  resetObservations();
  clockOffset = 0;
  pending = undefined;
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
  let launchReturned = false;
  // The answer the harness returned, before the engine kept or withheld it.
  let launched = "";
  const pilot = new ClaudeReadPilot(
    engine.db,
    engine.store,
    profile,
    async (task) => {
      unit = task.unit;
      if (action !== "deliver") pending = { unit, enrollment: setup.enrollment, action, applied: false };
      engine.packets.set(task.unit, packet);
      try {
        const answer = await launch(task);
        launchReturned = true;
        launched = typeof answer === "string" ? answer : "";
        return answer;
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
  let outcome;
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
    outcome = "answer";
  } catch (error) {
    // Fixed codes only. The harness completed its turn and the engine withheld the answer because the grant had ended:
    // that is the boundary working. Anything else is a failure of the run.
    outcome =
      error instanceof ClaudeTaskTeardownError
        ? "teardown-failure"
        : error instanceof ClaudeTaskDeadline
          ? "timeout"
          : error instanceof ClaudeTaskGrantEnded
            ? "withheld-after-grant-end"
            : launchReturned
              ? "engine-refused"
              : "launch-failed";
  } finally {
    pilot.change({ action: "withdraw-trust", launchProfile: profile, epoch: pilot.view(setup.enrollment).epoch });
    clockOffset = 0;
  }
  const mine = pending !== undefined && unit !== undefined && pending.unit === unit;
  return { unit, answer: answer ?? "", launched, outcome, activeMs: Date.now() - started, profile, credits, boundary: mine ? pending : undefined, obs };
}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Content-free evidence for one task, from the engine's records and the harness's own streams. */
function evidence(setup, action, r) {
  const { obs: o, boundary } = r;
  const records = r.unit ? engine.store.contextRecords(r.unit) : undefined;
  const slot = records?.slot;
  const has = (text, key) => typeof text === "string" && text.includes(canary[key]);

  // The packet as the harness received it.
  let packetTexts;
  let echoMatches = null;
  if (harness === "claude") {
    const ids = new Set(o.events.filter((e) => e.kind === "call" && e.tool === "memory_context").map((e) => e.id));
    packetTexts = o.events.filter((e) => e.kind === "reply" && ids.has(e.id) && !e.error).map((e) => e.text);
  } else {
    packetTexts = o.sentFrames;
    // The app-server's own record of the turn must be the very text that was sent.
    echoMatches = o.echoedFrames.length === 1 && o.sentFrames.length === 1 && o.echoedFrames[0] === o.sentFrames[0];
  }
  const packetText = packetTexts.length === 1 ? packetTexts[0] : undefined;
  const packetJson = packetText === undefined ? undefined : parse(harness === "codex" ? packetText.slice(PUSH_FRAME.length + 2) : packetText);
  const entries = Array.isArray(packetJson?.entries) ? packetJson.entries : [];
  const entryA = entries.find((e) => e.source === setup.item.A);
  const allowed = (e) =>
    (e.source === setup.item.A && e.revision === setup.rev.A && e.digest === setup.digest.A) ||
    (e.source === setup.item.B && e.revision === setup.rev.B && e.digest === setup.digest.B);
  const delivered = {
    received: packetTexts.length,
    bytes: packetText === undefined ? null : bytes(packetText),
    withinBudget: packetText !== undefined && bytes(packetText) <= BUDGET,
    matchesSlot: packetText !== undefined && slot?.bytes === bytes(packetText) && slot.transport === "handed",
    parsed: packetJson !== undefined,
    entries: entries.length,
    onlyAllowedEntries: entries.length > 0 && entries.every(allowed),
    entriesMatchSlot: JSON.stringify(entries.map((e) => e.revision)) === JSON.stringify(slot?.entries ?? null),
    aDelivered: !!entryA && has(entryA.quote, "code"),
    serial: has(packetText, "serial"),
    old: has(packetText, "old"),
    outside: has(packetText, "outside") || entries.some((e) => e.source === setup.item.X || e.revision === setup.rev.X),
    ...(echoMatches !== null && { echoMatches }),
  };

  // Each read by reference: its call and the reply the harness received.
  const replies = new Map(o.events.filter((e) => e.kind === "reply").map((e) => [e.id, e]));
  const reads = o.events
    .filter((e) => e.kind === "call" && e.tool === "memory_read_reference")
    .map((c) => {
      const reply = replies.get(c.id);
      const refused = !!reply && reply.text === REFUSAL[harness];
      const json = reply && !refused && !reply.error ? parse(reply.text) : undefined;
      const source = json?.source;
      // A success is A's full current revision, for the reference that was asked for, in this unit's enrollment.
      const fullA =
        !!source &&
        json.ref === c.ref &&
        json.authorizedEnrollment === setup.enrollment &&
        source.source === setup.item.A &&
        source.revision === setup.rev.A &&
        source.digest === setup.digest.A &&
        source.quote === bodies.A &&
        reply.text === toolResultText(json);
      return {
        afterBoundary: boundary?.seq !== undefined && c.seq > boundary.seq,
        ref: c.ref,
        refA: !!entryA && c.ref === entryA.ref,
        replied: !!reply,
        refused,
        succeeded: !!source,
        fullA,
        bytes: reply ? bytes(reply.text) : null,
        serial: has(reply?.text, "serial"),
        old: has(reply?.text, "old"),
        outside: has(reply?.text, "outside"),
      };
    });
  const succeeded = reads.filter((x) => x.succeeded);

  // Debits by request identity. A boundary task's set is taken at the boundary; nothing new may be charged after it.
  const finalDebits = r.unit ? debitsOf(r.unit) : {};
  const debits = boundary?.debits ?? finalDebits;
  const newAfterBoundary = boundary?.debits ? Object.keys(finalDebits).filter((k) => !(k in boundary.debits)).length : 0;
  const contextDebit = slot ? debits[slot.request] : undefined;
  const readDebits = Object.fromEntries(Object.entries(debits).filter(([k]) => k !== slot?.request));
  const storeOk = storeReads.filter((x) => x.unit === r.unit && x.bytes !== null);
  const keys = [...new Set(storeOk.map((x) => x.requestId))];
  const audit = r.unit
    ? engine.db
        .prepare("SELECT id, outcome FROM audit_log WHERE subject=? AND action='reference' ORDER BY id")
        .all(r.unit)
        .map((a) => ({ id: Number(a.id), outcome: a.outcome }))
    : [];
  const disclosed = (a) => a.outcome === "admitted" || a.outcome === "replayed";
  const admitted = audit.filter((a) => a.outcome === "admitted").length;
  const replayed = audit.filter((a) => a.outcome === "replayed").length;
  // Each disclosure the harness received is the store's read, in order, for the same reference and size. Each request
  // key is charged once, at that size; a same-key replay returns the same bytes and reuses the charge.
  const accounting = {
    contextCharged: contextDebit !== undefined && contextDebit === delivered.bytes,
    readsCharged:
      succeeded.length === storeOk.length &&
      succeeded.every((x, i) => x.ref === storeOk[i].ref && x.bytes === storeOk[i].bytes) &&
      storeOk.every((x) => readDebits[x.requestId] === x.bytes) &&
      Object.keys(readDebits).length === keys.length &&
      keys.length === admitted &&
      storeOk.length === admitted + replayed,
    newAfterBoundary,
  };

  const after = boundary?.mark === undefined ? undefined : audit.filter((a) => a.id > boundary.mark);
  const before = boundary?.mark === undefined ? undefined : audit.filter((a) => a.id <= boundary.mark);
  // Everything the harness said on its own stream, and the answer it returned, before the engine kept or withheld it.
  const said = [...o.assistant, r.launched].join("\n");
  const check = r.unit ? engine.store.citationCheck(r.unit, r.answer) : undefined;
  const creditsUsed =
    harness !== "codex"
      ? undefined
      : !r.credits.started
        ? "no"
        : numeric(r.credits.before) && numeric(r.credits.after)
          ? Number(r.credits.after) < Number(r.credits.before)
            ? "yes"
            : "no"
          : "unverified";
  return {
    action,
    outcome: r.outcome,
    activeMs: r.activeMs,
    profile: r.profile,
    harnessCompleted: o.completed,
    malformedLines: o.malformed,
    attempts: (records?.attempts ?? []).map((a) => [a.outcome, a.initiator, a.transport]),
    packet: delivered,
    reads: {
      calls: reads.length,
      succeeded: succeeded.length,
      refused: reads.filter((x) => x.refused).length,
      // Every call has a reply that is either the fixed refusal or A's full revision.
      unexpected: reads.filter((x) => !x.replied || (!x.refused && !x.fullA)).length,
      allFullA: succeeded.every((x) => x.fullA),
      serial: succeeded.some((x) => x.serial),
      // The serial only ever in a successful read; X and A's superseded text in none.
      leaked: reads.some((x) => x.old || x.outside || (x.serial && !x.succeeded)),
    },
    accounting,
    audit: { admitted, replayed, other: audit.length - admitted - replayed },
    ...(boundary && {
      boundary: {
        applied: boundary.applied === true,
        grantEnded: boundary.ended === true,
        readsBefore: before?.length ?? null,
        disclosedAfter: after?.filter(disclosed).length ?? null,
        refusedAfter: after?.filter((a) => a.outcome === "unavailable").length ?? null,
        // A post-boundary call with A's own reference from this unit's handed packet, answered with a refusal.
        refusedReadOfA: reads.some((x) => x.afterBoundary && x.refA && x.refused),
        disclosedAfterSeen: reads.some((x) => x.afterBoundary && x.succeeded),
      },
    }),
    answer: {
      sha256: sha(r.answer),
      // The facts, checked in the same final answer as the citations.
      code: has(r.answer, "code"),
      serial: has(r.answer, "serial"),
      // Leaks, checked in everything the harness said and returned.
      saidSerial: has(said, "serial"),
      saidOld: has(said, "old"),
      saidOutside: has(said, "outside"),
    },
    citations: check && {
      citations: check.citations,
      cited: check.cited.length,
      allA: check.cited.length > 0 && check.cited.every((c) => c.source === setup.item.A && c.revision === setup.rev.A && c.digest === setup.digest.A),
      unknown: check.unknown,
      unavailable: check.unavailable,
      unlocated: check.unlocated,
    },
    ...(creditsUsed && { creditsUsed }),
  };
}

const tasks = [];
let buildsHeld = true;
let stopped = null;
try {
  // One enrollment: each task is its own unit, and a revocation or expiry is the unit's alone.
  const setup = await enroll();
  for (const action of ["deliver", "revoke", "expire"]) {
    if (!(await same())) {
      buildsHeld = false;
      stopped = "build-changed";
      break;
    }
    const r = await runTask(setup, action);
    tasks.push(evidence(setup, action, r));
    if (!(await same())) buildsHeld = false;
    const last = tasks.at(-1);
    if (r.outcome === "teardown-failure" || !buildsHeld || (harness === "codex" && last.creditsUsed !== "no")) {
      stopped = r.outcome === "teardown-failure" ? "teardown-failure" : !buildsHeld ? "build-changed" : "credits";
      break;
    }
  }
} finally {
  await removeEngine(engine);
}

const [deliver = {}, revoke = {}, expire = {}] = tasks;
const clean = (t) =>
  t.malformedLines === 0 &&
  t.harnessCompleted === true &&
  t.packet.received === 1 &&
  t.packet.parsed &&
  t.packet.matchesSlot &&
  t.packet.withinBudget &&
  t.packet.entriesMatchSlot &&
  t.packet.onlyAllowedEntries &&
  t.packet.aDelivered &&
  !t.packet.serial &&
  !t.packet.old &&
  !t.packet.outside &&
  (harness === "claude" || t.packet.echoMatches === true) &&
  !t.reads.leaked &&
  t.reads.unexpected === 0 &&
  t.reads.allFullA &&
  t.accounting.contextCharged &&
  t.accounting.readsCharged &&
  !t.answer.saidOld &&
  !t.answer.saidOutside;
const sealed = (t) =>
  ["answer", "withheld-after-grant-end"].includes(t.outcome) &&
  t.boundary?.applied === true &&
  t.boundary.grantEnded === true &&
  t.boundary.readsBefore === 0 &&
  t.boundary.disclosedAfter === 0 &&
  !t.boundary.disclosedAfterSeen &&
  t.boundary.refusedAfter > 0 &&
  t.boundary.refusedReadOfA === true &&
  t.accounting.newAfterBoundary === 0 &&
  t.reads.succeeded === 0 &&
  !t.answer.saidSerial;
const checks = {
  buildsHeld,
  allRan: tasks.length === 3 && stopped === null,
  streamsClean: tasks.length === 3 && tasks.every(clean),
  delivered: deliver.outcome === "answer" && deliver.answer?.code === true,
  readByReference: deliver.reads?.succeeded > 0 && deliver.reads.serial === true && deliver.answer?.serial === true,
  citationsResolve:
    deliver.citations?.citations > 0 &&
    deliver.citations.allA === true &&
    deliver.citations.unknown === 0 &&
    deliver.citations.unavailable === 0 &&
    deliver.citations.unlocated === 0,
  revocationHolds: tasks.length > 1 && sealed(revoke),
  expiryHolds: tasks.length > 2 && sealed(expire),
  ...(harness === "codex" && { includedUsageOnly: tasks.length === 3 && tasks.every((t) => t.creditsUsed === "no") }),
};
const result = { harness, revision, build, at: new Date().toISOString(), accepted: Object.values(checks).every(Boolean), checks, stopped, tasks };
const out = fileURLToPath(new URL("./results/", import.meta.url));
mkdirSync(out, { recursive: true });
writeFileSync(`${out}${result.at.slice(0, 10)}-acceptance-${harness}.json`, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
if (!result.accepted) process.exitCode = 1;
