// Windows-only generated qualification of the Connector-launched Codex app-server adapter.
//
//   node experiments/codex-qualification/app-server-check.mjs
//
// Runs the registered Codex build against a scripted Responses endpoint on 127.0.0.1 with generated records. Submits
// nothing to any provider. Arms: read, observation, refused argument shape, owner stop, deadline, an unexpected
// server request, the engine-pushed context packet with a read by reference, and a raw two-thread attribution and
// ephemeral-resume probe outside the adapter.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { openDb } from "../../src/db.ts";
import { CasePacket } from "../../src/knowledge/case-packet.ts";
import { ClaudeReadPilot } from "../../src/knowledge/claude-read-pilot.ts";
import {
  CODEX_DISABLED_BUILTINS,
  CODEX_LOOPBACK_MODEL,
  CODEX_LOOPBACK_OBSERVE_PROFILE,
  CODEX_LOOPBACK_READ_PROFILE,
  codexPilotProfile,
  createCodexTaskLauncher,
  qualifiedCodexExecutable,
} from "../../src/knowledge/codex-task-launcher.ts";
import { OwnerCuration } from "../../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { ClaudeTaskReads } from "../../src/knowledge/task-reads.ts";
import { AuditLog } from "../../src/messaging/audit.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { PUSHED_CONTEXT_FRAME } from "../../src/tool-text.ts";

if (process.platform !== "win32") throw Error("Run on Windows.");
const temp = realpathSync.native(tmpdir());
const query = "generated codex fixture";
const visible = `${query} records a forty second limit for synthetic tasks.`;
const hidden = `${query} is an owner only note about a private calendar.`;
const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 };

// The scripted model chains real handles from the tool outputs it receives.
function startModel() {
  const state = { mode: "read", requests: 0, toolSets: [], hold: null, failure: undefined };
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
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        state.failure ??= `unexpected ${req.method} ${req.url}`;
        return res.writeHead(404).end();
      }
      state.requests++;
      const request = JSON.parse(body);
      state.toolSets.push((request.tools ?? []).map((t) => t.name ?? t.type).sort());
      const outputs = (request.input ?? []).filter((i) => i.type === "function_call_output").map((i) => i.output);
      let last;
      try {
        last = outputs.length ? JSON.parse(outputs.at(-1)) : undefined;
      } catch {
        last = outputs.at(-1);
      }
      if (state.mode === "user-input" && outputs.length === 1) state.userInput = outputs[0];
      if (state.hold && outputs.length === state.hold.after) {
        state.hold.reached.resolve();
        await state.hold.release;
        if (res.destroyed) return;
      }
      if (state.mode === "probe") return sse(res, outputs.length ? say("DONE") : call("memory_search", { query }));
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
      if (state.mode === "user-input" && !outputs.length)
        return sse(
          res,
          call("request_user_input", {
            questions: [{ id: "q1", header: "Check", question: "Continue?", options: [{ label: "Yes", description: "Continue." }, { label: "No", description: "Stop." }] }],
          }),
        );
      if (state.mode === "bad-args" && !outputs.length) return sse(res, call("memory_search", { query: 5 }));
      const offset = state.mode === "bad-args" || state.mode === "user-input" ? 1 : 0;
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
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ state, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) }),
    ),
  );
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

async function arm(model, name, { observations = false, mode = name, taskMs = 60000, hold, expect = "answer" } = {}) {
  const root = mkdtempSync(join(temp, "ac-codex-check-"));
  const profile = observations ? CODEX_LOOPBACK_OBSERVE_PROFILE : CODEX_LOOPBACK_READ_PROFILE;
  const stages = [];
  const f = fixture(
    root,
    profile,
    (store) => createCodexTaskLauncher({ store, profile, modelUrl: model.url, observations, checkpoint: (s) => stages.push(s) }),
    taskMs,
    observations,
  );
  Object.assign(model.state, { mode, requests: 0, toolSets: [], hold: undefined, read: undefined, receipt: undefined, userInput: undefined, failure: undefined });
  const before = scratch();
  const started = Date.now();
  try {
    if (hold) {
      model.state.hold = { after: hold, reached: Promise.withResolvers(), release: new Promise(() => {}) };
      model.state.hold.reached.promise.then(() => {
        if (expect === "stop") f.pilot.change({ action: "stop", unit: f.pilot.view(f.enrollment).active.unit });
      });
    }
    const run = f.pilot.run({ ...f.request, ...(observations && { observe: true }) }, new AbortController().signal, () => {});
    const outcome = await run.then(
      (r) => ({ answer: r.answer }),
      (e) => ({ error: e.message }),
    );
    const unit = f.db.prepare("SELECT unit FROM knowledge_read_units").get()?.unit;
    const debits = unit ? f.db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit).n : 0;
    const audit = new AuditLog(f.db)
      .recent()
      .reverse()
      .filter((r) => r.subject === unit && r.action !== "grant")
      .map((r) => `${r.action}:${r.outcome}`);
    if (process.env.CODEX_CHECK_DEBUG) console.error(name, JSON.stringify({ outcome, stages, requests: model.state.requests, toolSets: model.state.toolSets, audit }));
    assert.equal(model.state.failure, undefined, model.state.failure);
    if (expect === "answer") assert.equal(outcome.answer, visible);
    else assert.match(outcome.error ?? "", /unavailable/i);
    assert.deepEqual(f.pilot.view(f.enrollment).units, []);
    if (unit) assert.equal(f.db.prepare("SELECT revoked FROM knowledge_read_units WHERE unit=?").get(unit).revoked, 1);
    assert.deepEqual(scratch(), before, "Codex scratch removed");
    for (const tools of model.state.toolSets)
      assert.deepEqual(tools, ["memory_get_source", ...(observations ? ["memory_propose"] : []), "memory_search", "request_user_input"]);
    const result = { ...(mode === "user-input" && { userInput: model.state.userInput }), arm: name, outcome: expect === "answer" ? "answer" : "refused", ms: Date.now() - started, modelRequests: model.state.requests, debits, audit, stages };
    if (observations) {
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
  const profile = codexPilotProfile("reference", false);
  const stages = [];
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
    (store) => createCodexTaskLauncher({ store, profile, modelUrl: model.url, pilot, checkpoint }),
    taskMs,
    false,
    ["context", "reference"],
  );
  Object.assign(model.state, { mode: "push", requests: 0, toolSets: [], hold: undefined, pushed: undefined, prompted: undefined, referenceText: undefined, failure: undefined });
  const before = scratch();
  started = Date.now();
  try {
    const outcome = await f.pilot
      .run({ ...f.request, context: { query, budget: 2048, delivery: "push" } }, new AbortController().signal, () => {})
      .then(
        (r) => ({ answer: r.answer }),
        (e) => ({ error: e.message }),
      );
    const unit = f.db.prepare("SELECT unit FROM knowledge_read_units").get()?.unit;
    if (process.env.CODEX_CHECK_DEBUG) console.error("push", JSON.stringify({ outcome, stages, requests: model.state.requests, toolSets: model.state.toolSets }));
    if (lapse || revoke || fail) {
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
      const arm = lapse ? "push-lapsed" : revoke ? "push-revoked" : "push-checkpoint-failure";
      return { arm, outcome: "refused", ms: Date.now() - started, modelRequests: 0, stages };
    }
    assert.equal(model.state.failure, undefined, model.state.failure);
    assert.equal(outcome.answer, visible);
    assert.equal(model.state.prompted, true, "one framed packet, then one owner prompt, in the same user turn");
    const records = f.store.contextRecords(unit);
    assert.equal(records.offered, true);
    assert.equal(records.slot.transport, "handed");
    assert.equal(records.slot.bytes, Buffer.byteLength(model.state.pushed, "utf8"), "the model received exactly the measured text");
    assert.deepEqual(records.slot.entries, [f.shared]);
    // The read by reference is charged exactly what the model received.
    const debits = f.db.prepare("SELECT bytes FROM knowledge_read_debits WHERE unit=? ORDER BY at, rowid").all(unit).map((d) => Number(d.bytes));
    assert.deepEqual(debits, [records.slot.bytes, Buffer.byteLength(model.state.referenceText, "utf8")]);
    assert.deepEqual(
      records.attempts.map((a) => [a.outcome, a.initiator, a.transport]),
      [["released", "adapter", "handed"]],
    );
    assert.ok(!model.state.pushed.includes("owner only"), "the unshared record is not in the packet");
    for (const tools of model.state.toolSets) assert.deepEqual(tools, ["case_list", "case_read", "memory_read_reference", "request_user_input"]);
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
  const { exe, build } = await qualifiedCodexExecutable();
  const dir = mkdtempSync(join(temp, "ac-codex-probe-"));
  const start = (home) => {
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
        cwd: dir,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        env: { SystemRoot: process.env.SystemRoot, PATH: `${process.env.SystemRoot}\\System32`, CODEX_HOME: home, USERPROFILE: dir, PROBE_KEY: "generated" },
      },
    );
    const pending = new Map();
    const calls = [];
    const completed = [];
    let id = 0;
    createInterface({ input: child.stdout }).on("line", (line) => {
      const m = JSON.parse(line);
      if (m.id !== undefined && !m.method) return pending.get(m.id)?.(m);
      if (m.method === "item/tool/call") {
        calls.push({ threadId: m.params.threadId, turnId: m.params.turnId });
        child.stdin.write(`${JSON.stringify({ id: m.id, result: { contentItems: [{ type: "inputText", text: '{"matches":[]}' }], success: true } })}\n`);
      } else if (m.method === "turn/completed") completed.push(m.params.turn.id);
    });
    const request = (method, params) =>
      new Promise((resolve) => {
        const i = ++id;
        pending.set(i, resolve);
        child.stdin.write(`${JSON.stringify({ id: i, method, params })}\n`);
      });
    return { child, request, calls, completed };
  };
  const homeA = join(dir, "a");
  const homeB = join(dir, "b");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(homeA);
  mkdirSync(homeB);
  Object.assign(model.state, { mode: "probe", requests: 0, toolSets: [], hold: undefined, failure: undefined });
  const a = start(homeA);
  try {
    await a.request("initialize", { clientInfo: { name: "agent-connector-probe", version: "0.0.1" }, capabilities: { experimentalApi: true } });
    a.child.stdin.write('{"method":"initialized"}\n');
    const tools = [{ name: "memory_search", description: "Search.", inputSchema: { type: "object", properties: { query: { type: "string" } } } }];
    const threads = [];
    for (let n = 0; n < 2; n++) {
      const t = await a.request("thread/start", { cwd: dir, ephemeral: true, sandbox: "read-only", approvalPolicy: "never", environments: [], dynamicTools: tools });
      threads.push(t.result.thread.id);
    }
    const turns = [];
    for (const threadId of threads) turns.push((await a.request("turn/start", { threadId, input: [{ type: "text", text: "Probe.", text_elements: [] }] })).result.turn.id);
    const until = Date.now() + 60000;
    while (a.completed.length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.completed.length, 2);
    assert.equal(a.calls.length, 2);
    for (const c of a.calls) assert.equal(turns[threads.indexOf(c.threadId)], c.turnId, "each call names the thread and turn that made it");
    assert.notEqual(a.calls[0].threadId, a.calls[1].threadId);
    const b = start(homeB);
    try {
      await b.request("initialize", { clientInfo: { name: "agent-connector-probe", version: "0.0.1" }, capabilities: { experimentalApi: true } });
      b.child.stdin.write('{"method":"initialized"}\n');
      const resumed = await b.request("thread/resume", { threadId: threads[0] });
      assert.ok(resumed.error, "an ephemeral thread is not resumable by another server");
    } finally {
      b.child.kill();
    }
    return { arm: "two-thread attribution", build: build.version, threads: 2, callsAttributed: 2, ephemeralResumeRefused: true };
  } finally {
    a.child.kill();
    await new Promise((r) => setTimeout(r, 500));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const model = await startModel();
try {
  const results = [];
  results.push(await arm(model, "read"));
  results.push(await arm(model, "observe", { observations: true }));
  results.push(await arm(model, "bad-args"));
  results.push(await arm(model, "stop", { mode: "read", hold: 1, expect: "stop" }));
  results.push(await arm(model, "deadline", { mode: "read", hold: 1, taskMs: 8000, expect: "deadline" }));
  const asked = await arm(model, "user-input");
  // Codex answers request_user_input itself outside Plan mode. No request reaches the engine.
  assert.match(String(asked.userInput), /unavailable in Default mode/);
  results.push({ ...asked, userInput: "refused by Codex" });
  results.push(await pushArm(model));
  results.push(await pushArm(model, { lapse: true }));
  results.push(await pushArm(model, { revoke: true }));
  results.push(await pushArm(model, { fail: true }));
  results.push(await attribution(model));
  console.log(JSON.stringify({ provider: "generated loopback", results }, null, 2));
} finally {
  await model.close();
}
