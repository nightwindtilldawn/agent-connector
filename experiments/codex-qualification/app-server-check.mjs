// Windows-only generated qualification of the Connector-launched Codex app-server adapter.
//
//   node experiments/codex-qualification/app-server-check.mjs
//
// Generated loopback only. Check the reviewed tool contract before responding to each request, including
// continuations and the separate attribution probe. No question is forwarded to a person.
import assert from "node:assert/strict";
import { checkQuestionHistory, questionCall } from "./message-fixture.ts";
import { checkModelTools } from "./model-tools.ts";
import { checkEphemeralResume, ProbeFailure, ThreadAttribution } from "./thread-attribution.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { openDb } from "../../src/db.ts";
import { CasePacket } from "../../src/knowledge/case-packet.ts";
import { ClaudeReadPilot, ClaudeTaskDeadline, ClaudeTaskTeardownError } from "../../src/knowledge/claude-read-pilot.ts";
import {
  CODEX_DISABLED_BUILTINS,
  CODEX_LOOPBACK_MODEL,
  CodexTaskProtocolRefusal,
  CodexTaskThread,
  codexLoopbackProfile,
  codexPilotProfile,
  createCodexTaskLauncher,
  qualifiedCodexExecutable,
} from "../../src/knowledge/codex-task-launcher.ts";
import { OwnerCuration } from "../../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { memorySearch } from "../../src/knowledge/memory-operations.ts";
import { stopTree } from "../../src/knowledge/process-tree.ts";
import { ClaudeTaskReads } from "../../src/knowledge/task-reads.ts";
import { AuditLog } from "../../src/messaging/audit.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { PUSHED_CONTEXT_FRAME } from "../../src/tool-text.ts";

if (process.platform !== "win32" || process.argv.length !== 2) throw Error("Run on Windows with no arguments.");
const { build } = await qualifiedCodexExecutable();
const surface = build.toolSurface ?? "legacy";
const profiles = {
  read: codexLoopbackProfile(false, surface),
  observe: codexLoopbackProfile(true, surface),
  push: codexPilotProfile("reference", false, surface),
};
const temp = realpathSync.native(tmpdir());
const query = "generated codex fixture";
const visible = `${query} records a forty second limit for synthetic tasks.`;
const hidden = `${query} is an owner only note about a private calendar.`;
const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 };

// The scripted model chains real handles from the tool outputs it receives.
function startModel(mode) {
  const state = { mode, arrivals: 0, requests: 0, failure: undefined };
  const profile = ["push", "observe", "probe"].includes(mode) ? mode : "read";
  const sse = (res, item) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const id = `resp_${state.requests}`;
    for (const e of [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, usage } },
    ])
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  };
  const call = (name, args) => ({ type: "function_call", id: `fc_${state.requests}`, call_id: `call_${state.requests}`, name, arguments: JSON.stringify(args) });
  const say = (text) => ({ type: "message", role: "assistant", id: `msg_${state.requests}`, content: [{ type: "output_text", text }] });
  const server = createServer(async (req, res) => {
    state.arrivals++;
    try {
      if (req.method !== "POST" || req.url !== "/v1/responses" || req.headers.authorization !== "Bearer generated") throw Error();
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4_000_000) throw Error();
      }
      state.requests++;
      const request = JSON.parse(body);
      checkModelTools([request.tools], profile, surface);
      const results = request.input.filter((i) => i.type === "function_call_output");
      if (state.spelling) checkQuestionHistory(state.requests, results);
      const outputs = results.map((i) => i.output);
      let last;
      try {
        last = outputs.length ? JSON.parse(outputs.at(-1)) : undefined;
      } catch {
        last = outputs.at(-1);
      }
      if (state.hold && outputs.length === state.hold.after) {
        state.hold.arrived = true;
        state.hold.onReady();
        return; // Leave the continuation open for owner stop or expiry.
      }
      if (state.mode === "probe") {
        const next = state.attribution.respond(request.input);
        return sse(res, next.answer ? say(next.answer) : { ...call(memorySearch.name, { query: next.query }), call_id: next.callId });
      }
      if (state.mode === "push") {
        // The first request must carry the framed packet as its own user text, apart from the owner's prompt.
        if (!outputs.length) {
          const messages = (request.input ?? [])
            .filter((i) => i.type === "message" && i.role === "user")
            .map((i) => (Array.isArray(i.content) ? i.content : []).map((c) => c.text));
          const texts = messages.flat();
          const framed = texts.filter((t) => typeof t === "string" && t.startsWith(PUSHED_CONTEXT_FRAME));
          state.pushed = framed[0];
          // Exactly one framed packet, then exactly one owner prompt, as the next item of the same user message.
          const turn = messages.find((m) => m.includes(state.pushed));
          state.prompted =
            framed.length === 1 &&
            texts.filter((t) => t === "Find the generated fixture.").length === 1 &&
            turn?.[turn.indexOf(state.pushed) + 1] === "Find the generated fixture.";
          const packet = state.pushed ? JSON.parse(state.pushed.slice(PUSHED_CONTEXT_FRAME.length + 2)) : undefined;
          if (!packet?.entries?.[0]?.ref) state.failure ??= "no pushed packet";
          return sse(res, call("memory_read_reference", { ref: packet?.entries?.[0]?.ref }));
        }
        state.referenceText = outputs.at(-1);
        return sse(res, say(last?.source?.quote ?? "missing"));
      }
      if (state.spelling && !outputs.length) return sse(res, questionCall(state.spelling, "fc_1", "call_1"));
      if (state.mode === "bad-args" && !outputs.length) return sse(res, call("memory_search", { query: 5 }));
      const offset = state.mode === "bad-args" || state.spelling ? 1 : 0;
      if (outputs.length === offset) return sse(res, call("memory_search", { query }));
      const handle = outputs.length - offset;
      if (handle === 1) {
        const match = last?.matches?.[0];
        if (!match) state.failure ??= "no search match";
        return sse(res, call("memory_get_source", { revision: match?.revision, digest: match?.digest }));
      }
      if (handle === 2 && state.mode === "observe") {
        const source = last?.source;
        state.read = source;
        const start = [...source.quote].length - [...visible].length;
        return sse(res, call("memory_propose", { revision: source.revision, digest: source.digest, start, end: start + [...query].length }));
      }
      if (handle === 2) return sse(res, say(last?.source?.quote ?? "missing"));
      state.receipt = last;
      return sse(res, say(state.read?.quote ?? "missing"));
    } catch (e) {
      state.failure ??= e instanceof CodexTaskProtocolRefusal ? e :
        e instanceof Error && e.message.startsWith("[codex-task] protocol refusal: responses ") ? e.message : "Invalid generated request.";
      res.writeHead(400).end();
    }
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ state, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => (server.close(r), server.closeAllConnections())) }),
    ),
  );
}

// A separate endpoint per arm keeps late requests attributable until the server drains.
async function run(mode, exercise) {
  progress = { arm: mode, phase: "endpoint" };
  const model = await startModel(mode);
  let result, failure;
  try {
    progress.phase = "setup";
    result = await exercise(model);
  } catch (error) {
    failure = error;
  } finally {
    await model.close();
  }
  // A failed teardown takes precedence. A validator's rejection precedes the client's resulting HTTP error.
  if (failure instanceof ClaudeTaskTeardownError) throw failure;
  if (model.state.failure instanceof CodexTaskProtocolRefusal) throw model.state.failure;
  if (model.state.failure) throw Error(model.state.failure);
  if (failure) throw failure;
  if (model.state.arrivals !== model.state.requests || result.modelRequests !== model.state.requests)
    throw Error("[codex-task] protocol refusal: responses request-count");
  return result;
}

function fixture(root, profile, launcher, taskMs, observations, operations) {
  const db = openDb(":memory:");
  const registered = new Projects(db).register(root);
  assert.ok(registered.ok);
  const enrollment = randomUUID();
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: registered.root });
  const curation = new OwnerCuration(db, owner);
  const shared = randomUUID();
  const other = randomUUID();
  curation.change({ action: "submit", enrollment, item: shared, id: shared, predecessor: null, body: visible });
  curation.change({ action: "submit", enrollment, item: other, id: other, predecessor: null, body: hidden });
  const store = new ClaudeTaskReads(db);
  const pilot = new ClaudeReadPilot(db, store, profile, launcher(store), taskMs, undefined, observations, operations);
  pilot.change({ action: "trust", launchProfile: profile, epoch: null });
  pilot.change({ action: "collection", enrollment, collection: null, name: "Task evidence", includeNew: false });
  const first = pilot.view(enrollment);
  pilot.change({ action: "classify", enrollment, collection: first.collection.id, items: [shared], share: true });
  const view = pilot.view(enrollment);
  return { db, pilot, store, curation, enrollment, shared, request: { enrollment, collection: view.collection.id, epoch: view.epoch, prompt: "Find the generated fixture." } };
}

const scratch = () => readdirSync(temp).filter((n) => n.startsWith("ac-codex-task-"));

async function arm(model, name, { observations = false, spelling, taskMs = 60000, expect = "answer" } = {}) {
  const root = mkdtempSync(join(temp, "ac-codex-check-"));
  const profile = observations ? profiles.observe : profiles.read;
  const stages = [];
  const refusals = [];
  const f = fixture(
    root,
    profile,
    (store) => createCodexTaskLauncher({ store, profile, toolSurface: surface, modelUrl: model.url, observations, checkpoint: (s) => stages.push(s), onProtocolRefusal: error => refusals.push(error) }),
    taskMs,
    observations,
  );
  model.state.spelling = spelling;
  const before = scratch();
  const started = Date.now();
  try {
    if (expect !== "answer") {
      model.state.hold = {
        after: 1,
        onReady() {
          if (expect === "stop") f.pilot.change({ action: "stop", unit: f.pilot.view(f.enrollment).active.unit });
        },
      };
    }
    progress.phase = "launch";
    const run = f.pilot.run({ ...f.request, ...(observations && { observe: true }) }, new AbortController().signal, () => {});
    const outcome = await run.then(
      (r) => ({ answer: r.answer }),
      (e) => ({ error: e }),
    );
    const unit = f.db.prepare("SELECT unit FROM knowledge_read_units").get()?.unit;
    const debits = unit ? f.db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit).n : 0;
    const audit = new AuditLog(f.db)
      .recent()
      .reverse()
      .filter((r) => r.subject === unit && r.action !== "grant")
      .map((r) => `${r.action}:${r.outcome}`);
    if (outcome.error instanceof ClaudeTaskTeardownError) throw outcome.error;
    if (refusals.length) throw refusals[0];
    progress.phase = "outcome";
    const answer = expect === "answer";
    if (answer) assert.ok(outcome.answer === visible, "expected complete fixture answer");
    else {
      assert.ok(model.state.hold.arrived, "held the expected continuation");
      assert.equal(outcome.error instanceof ClaudeTaskDeadline, expect === "deadline");
      assert.match(outcome.error?.message ?? "", /unavailable/i);
    }
    progress.phase = "revocation-and-removal";
    assert.deepEqual(f.pilot.view(f.enrollment).units, []);
    assert.ok(unit);
    assert.equal(f.db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(unit).revoked, 1);
    assert.deepEqual(scratch(), before, "Codex scratch removed");

    progress.phase = "request-and-debit-counts";
    const bad = name === "bad-args";
    // A client-side question refusal is neither a memory operation nor a debit.
    const expectedDebits = answer ? 2 : spelling ? 0 : 1;
    assert.equal(model.state.requests, 1 + expectedDebits + Number(bad || !!spelling) + Number(observations));
    assert.equal(debits, expectedDebits);
    progress.phase = "audit";
    assert.deepEqual(audit, [
      "knowledge-grant:recorded",
      ...(bad ? ["search:unavailable"] : []),
      ...(expectedDebits ? ["search:admitted"] : []),
      ...(answer ? ["read:admitted"] : []),
      ...(observations ? ["propose:candidate"] : []),
      "knowledge-revoke:recorded",
    ]);
    const result = { ...(spelling && { spelling, userInput: "refused by Codex" }), arm: name, outcome: answer ? "answer" : "refused", ms: Date.now() - started, modelRequests: model.state.requests, debits, audit, stages };
    if (observations) {
      progress.phase = "candidate-evidence";
      const page = f.curation.candidates(f.enrollment);
      assert.deepEqual(model.state.receipt?.candidate?.status, "candidate");
      assert.deepEqual(
        page.rows.map((r) => [r.author, r.revision, r.excerpt, r.status]),
        [[unit, f.shared, query, "candidate"]],
      );
      const proposals = new AuditLog(f.db).recent().filter((r) => r.action === "propose");
      assert.ok(!JSON.stringify(proposals).includes(query), "content-free proposal audit");
      result.observation = { receipt: "candidate", ownerVisible: true, contentFreeAudit: true };
    }
    return result;
  } finally {
    f.pilot.close();
    f.db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// The engine pushes the unit's packet into the first turn after task.ready; the agent reads further only through the
// packet's references. The exact text Codex sent to the model must be the text the debit measured.
// Variants hold the launcher at "released", between the release and the turn: `lapse` until the task expires,
// `revoke` revoking the unit's grant in the store, `fail` with a throwing checkpoint. Each must send nothing.
async function pushArm(model, { lapse = false, revoke = false, fail = false } = {}) {
  const root = mkdtempSync(join(temp, "ac-codex-check-"));
  const profile = profiles.push;
  progress.arm = lapse ? "push-lapsed" : revoke ? "push-revoked" : fail ? "push-checkpoint-failure" : "push";
  const stages = [];
  const refusals = [];
  const taskMs = lapse ? 15000 : 60000;
  let started = Date.now();
  const checkpoint = (s) => {
    stages.push(s);
    if (s !== "released") return;
    if (lapse) while (Date.now() < started + taskMs + 1000);
    if (revoke) f.store.revoke(f.db.prepare("SELECT unit FROM knowledge_read_units").get().unit);
    if (fail) throw new Error("checkpoint failure");
  };
  const pilot = { packet: new CasePacket("0".repeat(64), new Map()), memory: "reference" };
  const f = fixture(
    root,
    profile,
    (store) => createCodexTaskLauncher({ store, profile, toolSurface: surface, modelUrl: model.url, pilot, checkpoint, onProtocolRefusal: error => refusals.push(error) }),
    taskMs,
    false,
    ["context", "reference"],
  );
  progress.phase = "launch";
  const before = scratch();
  started = Date.now();
  try {
    const outcome = await f.pilot
      .run({ ...f.request, context: { query, budget: 2048, delivery: "push" } }, new AbortController().signal, () => {})
      .then(
        (r) => ({ answer: r.answer }),
        (e) => ({ error: e }),
      );
    const unit = f.db.prepare("SELECT unit FROM knowledge_read_units").get()?.unit;
    if (outcome.error instanceof ClaudeTaskTeardownError) throw outcome.error;
    progress.phase = "push-refusal";
    const expectLapse = lapse || revoke;
    for (const error of refusals) if (!expectLapse || error.phase !== "push" || error.reason !== "lapsed") throw error;
    assert.equal(refusals.length, Number(expectLapse));
    progress.phase = "revocation";
    assert.ok(unit);
    assert.deepEqual(f.pilot.view(f.enrollment).units, []);
    assert.equal(f.db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(unit).revoked, 1);
    if (lapse || revoke || fail) {
      progress.phase = "withdrawn-before-turn";
      // Released, never sent: no turn reached the model, and the delivery is unknown.
      assert.ok(outcome.error, "the lapsed task is refused");
      assert.equal(model.state.requests, 0, "nothing reached the model");
      const records = f.store.contextRecords(unit);
      assert.equal(records.slot.transport, "unknown");
      assert.deepEqual(
        records.attempts.map((a) => [a.outcome, a.initiator, a.transport]),
        [["released", "adapter", "unknown"]],
      );
      assert.deepEqual(scratch(), before, "Codex scratch removed");
      return { arm: progress.arm, outcome: "refused", ms: Date.now() - started, modelRequests: 0, stages };
    }
    progress.phase = "push-delivery";
    assert.equal(model.state.requests, 2);
    assert.ok(outcome.answer === visible, "expected complete fixture answer");
    assert.equal(model.state.prompted, true, "one framed packet, then one owner prompt, in the same user turn");
    const records = f.store.contextRecords(unit);
    assert.equal(records.offered, true);
    assert.equal(records.slot.transport, "handed");
    assert.equal(records.slot.bytes, Buffer.byteLength(model.state.pushed, "utf8"), "the model received exactly the measured text");
    assert.deepEqual(records.slot.entries, [f.shared]);
    progress.phase = "reference-accounting";
    // The read by reference is charged exactly what the model received.
    const debits = f.db.prepare("SELECT bytes FROM knowledge_read_debits WHERE unit=? ORDER BY at, rowid").all(unit).map((d) => Number(d.bytes));
    assert.deepEqual(debits, [records.slot.bytes, Buffer.byteLength(model.state.referenceText, "utf8")]);
    assert.deepEqual(
      records.attempts.map((a) => [a.outcome, a.initiator, a.transport]),
      [["released", "adapter", "handed"]],
    );
    assert.ok(!model.state.pushed.includes("owner only"), "the unshared record is not in the packet");

    assert.deepEqual(scratch(), before, "Codex scratch removed");
    return { arm: "push", outcome: "answer", ms: Date.now() - started, modelRequests: model.state.requests, pushedBytes: records.slot.bytes, stages };
  } finally {
    f.pilot.close();
    f.db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// Outside the adapter: one app-server, two threads. Each call must carry the thread and turn that made it,
// and an ephemeral thread cannot be resumed by a new server.
async function attribution(model) {
  const dir = mkdtempSync(join(temp, "ac-codex-probe-"));
  const attribution = new ThreadAttribution();
  model.state.attribution = attribution;
  const home = join(dir, "home");
  const workspace = join(dir, "workspace");
  for (const folder of [home, workspace, join(home, "local"), join(home, "roaming"), join(home, "temp")]) mkdirSync(folder);
  let removable = true;
  async function start() {
    const { exe, build: current } = await qualifiedCodexExecutable();
    assert.equal(current.sha256, build.sha256);
    assert.equal(current.version, build.version);
    const child = spawn(
      exe,
      [
        "app-server",
        ...[
          'model_provider="probe"',
          'model_providers.probe.name="probe"',
          `model_providers.probe.base_url="${model.url}"`,
          'model_providers.probe.wire_api="responses"',
          'model_providers.probe.env_key="PROBE_KEY"',
          `model="${CODEX_LOOPBACK_MODEL}"`,
          ...CODEX_DISABLED_BUILTINS,
        ].flatMap((c) => ["-c", c]),
      ],
      {
        cwd: workspace,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, "System32"),
          CODEX_HOME: home, USERPROFILE: home, HOME: home, PROBE_KEY: "generated",
          LOCALAPPDATA: join(home, "local"), APPDATA: join(home, "roaming"), TEMP: join(home, "temp"), TMP: join(home, "temp"),
        },
      },
    );
    const closed = new Promise((resolve) => child.once("close", resolve));
    const failure = new ProbeFailure();
    const fail = failure.fail;
    const deadline = setTimeout(fail, 60000);
    child.once("error", fail);
    child.once("close", fail);
    child.stdin.on("error", fail);
    const pending = new Map();
    const threads = new Map();
    const calls = new Map();
    const completed = Promise.withResolvers();
    let id = 0;
    const write = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      try {
        const m = JSON.parse(line);
        if (m.id !== undefined && !m.method) {
          const receive = pending.get(m.id);
          pending.delete(m.id);
          return receive(m);
        }
        const thread = threads.get(m.params?.threadId);
        if (m.id !== undefined) {
          if (m.method !== "item/tool/call" || !thread) throw new CodexTaskProtocolRefusal("request", "request-method");
          assert.equal(thread.toolCall(m.params), memorySearch.name);
          const text = attribution.reply(m.params.threadId, m.params.callId, m.params.arguments);
          if (calls.has(m.id)) throw new CodexTaskProtocolRefusal("probe", "duplicate-request");
          calls.set(m.id, text);
          // Both calls must be simultaneously outstanding. Release distinct responses only once both bindings pass.
          if (calls.size === 2) for (const [id, text] of calls) write({ id, result: { contentItems: [{ type: "inputText", text }], success: true } });
        } else if (!thread && (m.method === "error" || m.method === "turn/completed" || m.method === "turn/started" || m.method === "item/started" || m.method === "item/completed")) {
          throw new CodexTaskProtocolRefusal("probe", "foreign-effect");
        } else if (thread?.notification(m.method, m.params)) {
          attribution.completed(thread.threadId, thread.answer);
          if (threads.size === 2 && [...threads.values()].every(t => t.completed)) completed.resolve();
        }
      } catch (error) {
        fail(error);
      }
    });
    const wait = (promise) => failure.wait(promise);
    const request = (method, params) => {
      const reply = Promise.withResolvers();
      pending.set(++id, reply.resolve);
      write({ id, method, params });
      return wait(reply.promise);
    };
    const stop = async () => {
      clearTimeout(deadline);
      lines.close();
      child.off("close", fail);
      if (!child.pid || child.exitCode !== null || child.signalCode !== null || !(await stopTree(child.pid, closed))) {
        removable = false;
        throw new ClaudeTaskTeardownError();
      }
      failure.check();
    };
    return { threads, request, write, stop, workspace, home, finished: () => wait(completed.promise) };
  }
  async function initialize(server) {
    const init = await server.request("initialize", { clientInfo: { name: "agent-connector-probe", version: "0.0.1" }, capabilities: { experimentalApi: true } });
    server.write({ method: "initialized" });
    return init.result;
  }
  let a;
  try {
    a = await start();
    progress.phase = "initialize";
    const init = await initialize(a);
    const { name, description, inputSchema } = memorySearch;
    const dynamicTools = [{ name, description, inputSchema }];
    const thread = (server) => new CodexTaskThread({ home: server.home, workspace: server.workspace, version: build.version, model: CODEX_LOOPBACK_MODEL, provider: "probe", tools: [name] });
    progress.phase = "two-threads";
    for (let n = 0; n < 2; n++) {
      const t = thread(a);
      t.initialized(init);
      const start = await a.request("thread/start", { cwd: a.workspace, ephemeral: true, sandbox: "read-only", approvalPolicy: "never", environments: [], dynamicTools });
      const id = t.threadStarted(start.result);
      assert.ok(!a.threads.has(id));
      a.threads.set(id, t);
    }
    progress.phase = "turn-attribution";
    const prompts = new Map([...a.threads.keys()].map(id => [id, attribution.bind(id)]));
    for (const [threadId, t] of a.threads)
      t.turnStarted((await a.request("turn/start", { threadId, input: [{ type: "text", text: prompts.get(threadId), text_elements: [] }] })).result);
    await a.finished();
    progress.phase = "ephemeral-resume";
    const ids = [...a.threads.keys()];
    const first = a;
    a = undefined;
    await first.stop();
    const b = await start();
    try {
      thread(b).initialized(await initialize(b));
      for (const threadId of ids) {
        const resumed = await b.request("thread/resume", { threadId });
        checkEphemeralResume(resumed, threadId);
      }
    } finally {
      await b.stop();
    }
    progress.phase = "attribution-counts";
    assert.equal(model.state.requests, 4);
    return { arm: "two-thread attribution", build: build.version, threads: 2, callsAttributed: 2, sameHomeRestart: true, ephemeralResumeRefused: true, modelRequests: model.state.requests };
  } finally {
    try {
      await a?.stop();
    } finally {
      if (removable) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}

// Only harness-owned labels and protocol predicates may appear in failure output.
let progress;
const results = [];
const check = async (name, options) => results.push(await run(name, (model) => arm(model, name, options)));
try {
  await check("read");
  await check("observe", { observations: true });
  await check("bad-args");
  await check("stop", { expect: "stop" });
  await check("deadline", { taskMs: 8000, expect: "deadline" });
  await check("user-input", { spelling: surface === "message_user" ? "namespaced" : "legacy" });
  if (surface === "message_user") {
    await check("user-input-legacy", { spelling: "legacy" });
    await check("user-input-stop", { spelling: "namespaced", expect: "stop" });
  }
  for (const options of [{}, { lapse: true }, { revoke: true }, { fail: true }])
    results.push(await run("push", (model) => pushArm(model, options)));
  results.push(await run("probe", attribution));
  console.log(JSON.stringify({ provider: "generated loopback", version: build.version, sha256: build.sha256, surface, profiles, results }, null, 2));
} catch (error) {
  const predicate = error instanceof CodexTaskProtocolRefusal ? `${error.phase} ${error.reason}` :
    /^\[codex-task\] protocol refusal: (responses [a-z-]+)$/.exec(error.message)?.[1];
  const phase = error instanceof ClaudeTaskTeardownError ? "teardown" : progress.phase;
  console.error(`Generated Codex check failed at ${progress.arm}/${phase}.`);
  if (predicate) console.error(`[codex-task] protocol refusal: ${predicate}`);
  process.exitCode = 1;
}
