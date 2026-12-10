// Windows-only D4 handoff on generated records: one harness files an unverified observation and another retrieves it
// with its source. See docs/stage-8a-d4-handoff.md.
//
//   node experiments/d4-handoff/handoff-check.mjs [--claude-subscription] [--codex-subscription [--codex-credits]]
//
// Claude proposes through the engine workbench, with the production observe launcher. By default it uses a scripted
// loopback model; `--claude-subscription` sends one generated task to the owner's dedicated Claude subscription.
// Codex then receives through the Connector-launched app-server adapter on the same ledger. By default it uses a
// scripted Responses endpoint on 127.0.0.1; `--codex-subscription` sends one generated task through the owner's
// dedicated ChatGPT sign-in; `--codex-credits`, approved by the owner per run, lets it draw on purchased credits when
// the plan's included usage is exhausted. Trust moves from the Claude profile to the Codex profile in between.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { freePort } from "../../test/workbench-client.ts";
import { startScriptedModel } from "../claude-qualification/scripted-model.mjs";
import { fixtureHomes, startFixtureWorkbench } from "../claude-qualification/workbench-read-fixture.mjs";

const args = process.argv.slice(2);
const claudeGenuine = args.includes("--claude-subscription");
const codexGenuine = args.includes("--codex-subscription");
const codexCredits = args.includes("--codex-credits");
if (process.platform !== "win32" || args.length !== Number(claudeGenuine) + Number(codexGenuine) + Number(codexCredits) || (codexCredits && !codexGenuine))
  throw Error("Run on Windows with no argument, --claude-subscription and/or --codex-subscription [--codex-credits].");
const control = "/api/v1/knowledge/claude-task";
const sha = (text) => createHash("sha256").update(text).digest("hex");
const points = (text) => Array.from(text);

// A scripted Responses endpoint for the receiving Codex task. It chains the real handles it is given.
function startCodexModel() {
  const state = { requests: 0, toolSets: [], observations: undefined, quote: undefined, failure: undefined };
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 };
  const reply = (res, item) => {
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
  const call = (name, input) => ({ type: "function_call", id: `fc_${state.requests}`, call_id: `call_${state.requests}`, name, arguments: JSON.stringify(input) });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        state.failure ??= `unexpected ${req.method} ${req.url}`;
        return res.writeHead(404).end();
      }
      state.requests++;
      const request = JSON.parse(body);
      state.toolSets.push((request.tools ?? []).map((t) => t.name).sort());
      const outputs = (request.input ?? []).filter((i) => i.type === "function_call_output").map((i) => JSON.parse(i.output));
      if (!outputs.length) return reply(res, call("memory_search", { query: state.query }));
      if (outputs.length === 1) return reply(res, call("memory_get_source", outputs[0].matches?.[0] ?? {}));
      const { source, observations } = outputs[1];
      state.quote = source?.quote;
      state.observations = observations;
      const first = observations?.[0];
      const excerpt = first ? points(source.quote).slice(first.start, first.end).join("") : "none";
      return reply(res, { type: "message", role: "assistant", id: "msg_final", content: [{ type: "output_text", text: `${first?.id} ${excerpt}` }] });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ state, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) }),
    ),
  );
}

async function handoff(root) {
  const { openDb } = await import("../../src/db.ts");
  const { nativeObserveTools, nativeReadTools } = await import("../../src/knowledge/claude-read-launch.ts");
  const { ClaudeReadPilot } = await import("../../src/knowledge/claude-read-pilot.ts");
  const { CODEX_LOOPBACK_READ_PROFILE, CODEX_SUBSCRIPTION_READ_PROFILE, createCodexTaskLauncher } = await import("../../src/knowledge/codex-task-launcher.ts");
  const { OwnerCuration } = await import("../../src/knowledge/curation.ts");
  const { KnowledgeEnrollment } = await import("../../src/knowledge/enrollment.ts");
  const { ClaudeTaskReads } = await import("../../src/knowledge/task-reads.ts");
  const { AuditLog } = await import("../../src/messaging/audit.ts");
  const enrollment = randomUUID();
  const revision = randomUUID();
  const withheld = randomUUID();
  const query = claudeGenuine || codexGenuine ? "generated handoff sample" : `Generated handoff ${randomUUID()}`;
  const visible = `${query} records a ninety second limit for synthetic tasks.`;
  const hidden = `${query} is an owner only note about a private schedule.`;
  const cited = { start: 0, end: points(query).length };
  const workspace = join(root, "project");
  const dataDir = join(root, "engine");
  await mkdir(workspace);
  await mkdir(dataDir);
  const db = openDb(join(dataDir, "ledger.db"));
  let stage = 0;
  const claudeModel = claudeGenuine
    ? null
    : await startScriptedModel(false, false, undefined, undefined, async (req) => {
        const step = stage++;
        const text = (value) => [{ type: "text", text: value }];
        const tool = (id, name, input) => [{ type: "tool_use", id, name, input }];
        if (step === 0) return text("Ready.");
        if (step === 1) return tool("toolu_handoff_search", nativeReadTools[0], { query });
        const input = req.messages.filter((m) => m.role === "user").at(-1).content.find((b) => b.type === "tool_result");
        const result = JSON.parse(typeof input.content === "string" ? input.content : input.content[0].text);
        if (step === 2) return tool("toolu_handoff_read", nativeReadTools[1], result.matches[0]);
        if (step === 3) return tool("toolu_handoff_propose", nativeObserveTools[2], { revision, digest: sha(visible), ...cited });
        return text(result.candidate.id);
      });
  const codexModel = await startCodexModel();
  codexModel.state.query = query;
  let server;
  try {
    const recipient = claudeGenuine
      ? { deployment: { observations: true, current: () => true } }
      : { offline: { modelUrl: claudeModel.url, modelToken: claudeModel.token, observations: true } };
    let owner;
    ({ server, owner } = await startFixtureWorkbench({ root, db, port: await freePort(), ...recipient }));
    const ok = async (path, body) => {
      const r = await owner(path, body);
      assert.equal(r.status, 200, r.body?.error);
      return r.body;
    };
    const viewPath = `${control}?enrollment=${enrollment}`;
    const project = await ok("/api/v1/messaging/projects", { action: "register", path: workspace });
    await ok("/api/v1/knowledge/enrollment", { action: "enroll", id: enrollment, root: project.root });
    for (const [id, body] of [
      [revision, visible],
      [withheld, hidden],
    ])
      await ok("/api/v1/knowledge/records", { action: "submit", enrollment, item: id, id, predecessor: null, body });
    const initial = await ok(viewPath);
    await ok(control, { action: "trust", launchProfile: initial.launchProfile, epoch: null });
    await ok(control, { action: "collection", enrollment, collection: null, name: "Task evidence", includeNew: false });
    const before = await ok(viewPath);
    await ok(control, { action: "classify", enrollment, collection: before.collection.id, items: [revision], share: true });
    const selected = await ok(viewPath);

    // 1. Claude proposes.
    const prompt = claudeGenuine
      ? `Search once for '${query}', read the returned revision once, then call memory_propose once with that revision and digest, start ${cited.start} and end ${cited.end}. Finally reply with only the candidate id from the memory_propose result.`
      : "Find the generated fixture and record an observation.";
    const proposed = await ok(control, { action: "run", enrollment, collection: selected.collection.id, epoch: selected.epoch, prompt, observe: true });
    const curation = new OwnerCuration(db, new KnowledgeEnrollment(db));
    const page = curation.candidates(enrollment);
    assert.equal(page.rows.length, 1);
    const candidate = page.rows[0];
    assert.deepEqual([candidate.revision, candidate.start, candidate.end, candidate.excerpt, candidate.status], [revision, cited.start, cited.end, query, "candidate"]);
    assert.ok(proposed.answer.includes(candidate.id), "Claude received the candidate receipt");
    const claudeUnit = candidate.author;
    await ok(control, { action: "withdraw-trust", launchProfile: initial.launchProfile, epoch: selected.epoch });

    // 2. Codex retrieves the observation with its source, on the same ledger, under its own trusted profile.
    const store = new ClaudeTaskReads(db);
    const codexProfile = codexGenuine ? CODEX_SUBSCRIPTION_READ_PROFILE : CODEX_LOOPBACK_READ_PROFILE;
    const launcher = createCodexTaskLauncher(
      codexGenuine ? { store, profile: codexProfile, subscription: true, credits: codexCredits } : { store, profile: codexProfile, modelUrl: codexModel.url },
    );
    const pilot = new ClaudeReadPilot(db, store, codexProfile, launcher, 120000);
    pilot.change({ action: "trust", launchProfile: codexProfile, epoch: pilot.view(enrollment).epoch });
    const codexView = pilot.view(enrollment);
    assert.equal(codexView.collection.id, selected.collection.id);
    const received = await pilot.run(
      {
        enrollment,
        collection: codexView.collection.id,
        epoch: codexView.epoch,
        // The candidate id is only in the memory_get_source result, so repeating it proves the observation arrived.
        prompt: codexGenuine
          ? `Use memory_search once for '${query}', then memory_get_source once with the returned revision and digest. Reply with only the id of the first observation in that result.`
          : "Find what an earlier task flagged in the generated fixture.",
      },
      new AbortController().signal,
      () => {},
    );
    pilot.change({ action: "withdraw-trust", launchProfile: codexProfile, epoch: pilot.view(enrollment).epoch });
    if (codexGenuine) {
      assert.equal(codexModel.state.requests, 0);
      assert.ok(received.answer.includes(candidate.id), "Codex repeated the observation's id");
    } else {
      assert.equal(codexModel.state.failure, undefined, codexModel.state.failure);
      assert.equal(received.answer, `${candidate.id} ${query}`);
      assert.equal(codexModel.state.quote, visible);
      assert.deepEqual(codexModel.state.observations, [
        { id: candidate.id, kind: "observation", status: "candidate", verification: "unverified", start: cited.start, end: cited.end },
      ]);
      for (const tools of codexModel.state.toolSets) assert.deepEqual(tools, ["memory_get_source", "memory_search", "request_user_input"]);
    }
    const units = db.prepare("SELECT unit, revoked FROM knowledge_read_units").all();
    const codexUnit = units.find((u) => u.unit !== claudeUnit)?.unit;
    assert.ok(codexUnit && units.every((u) => u.revoked === 1));
    const debits = (unit) => db.prepare("SELECT count(*) AS n FROM knowledge_read_debits WHERE unit=?").get(unit).n;
    const audit = new AuditLog(db).recent().reverse();
    const actions = (unit) => audit.filter((r) => r.subject === unit && ["search", "read", "propose"].includes(r.action)).map((r) => `${r.action}:${r.outcome}`);
    assert.deepEqual(actions(claudeUnit), ["search:admitted", "read:admitted", "propose:candidate"]);
    // A genuine model may search more than once; it must still have searched and then read.
    if (codexGenuine) assert.ok(actions(codexUnit).includes("search:admitted") && actions(codexUnit).at(-1) === "read:admitted", actions(codexUnit).join());
    else assert.deepEqual(actions(codexUnit), ["search:admitted", "read:admitted"]);
    assert.ok(!JSON.stringify(audit).includes(query), "content-free audit");
    return {
      proposer: { harness: "claude", provider: claudeGenuine ? "first-party personal subscription" : "generated loopback", debits: debits(claudeUnit), audit: actions(claudeUnit) },
      receiver: {
        harness: "codex",
        provider: codexGenuine ? `ChatGPT subscription (dedicated sign-in${codexCredits ? ", credits allowed" : ""})` : "generated loopback",
        debits: debits(codexUnit),
        audit: actions(codexUnit),
        observationReceived: codexGenuine
          ? { delivery: "candidate id repeated by the model" }
          : { kind: "observation", status: "candidate", verification: "unverified", sameCandidate: true, excerptMatchesSpan: true },
      },
      withheldRecordDisclosed: false,
      unitsRevoked: units.length,
    };
  } finally {
    if (server?.listening) await new Promise((resolve) => (server.close(resolve), server.closeAllConnections()));
    await claudeModel?.close();
    await codexModel.close();
    db.close();
  }
}

const localAppData = process.env.LOCALAPPDATA;
const temp = await realpath(tmpdir());
const isolated = await mkdtemp(join(temp, "ac-d4-handoff-"));
let result;
let safe = false;
try {
  process.env.TEMP = isolated;
  process.env.TMP = isolated;
  // The generated-loopback launcher accepts only this fixture layout under TEMP.
  const root = await mkdtemp(join(isolated, "ac-workbench-test-"));
  Object.assign(process.env, fixtureHomes(root));
  // The dedicated Claude sign-in lives under the real local app data. The engine's own data stays in the fixture.
  // The same holds for the dedicated Codex sign-in.
  if (claudeGenuine || codexGenuine) process.env.LOCALAPPDATA = localAppData;
  result = await handoff(root);
  safe = true;
} finally {
  // Both launchers place their native scratch under the fixture's TEMP. Keep everything if any of it remains.
  const native = (await readdir(isolated)).filter((n) => n.startsWith("ac-codex-task-") || n.startsWith("ac-workbench-claude-"));
  if (safe && !native.length && (await realpath(isolated)) === isolated && dirname(isolated) === temp && basename(isolated).startsWith("ac-d4-handoff-"))
    await rm(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  else console.error("Retained generated fixture directory under TEMP:", basename(isolated));
}
console.log(JSON.stringify({ generatedOnly: true, ...result }, null, 2));
