// Approvals end to end: payload → card → decision → hook output, the
// settings installer, and the server's safety checks. Uses temporary folders
// only; the real ~/.claude is never touched.
import { freePort, APP_BEARER, WORKBENCH_KEY, WORKBENCH_INSTANCE, wb } from "./workbench-client.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { get } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RequestView, SessionView } from "../src/api-types.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-req-"));
after(() => rmSync(root, { recursive: true, force: true }));
const dataDir = join(root, "data");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = dataDir;
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1"; // never start the real Codex
process.env.GROK_BOT_DIR = join(root, "grok-bot-none"); // never the real Grok Bot cache
process.env.GROK_HOME ??= join(root, "grok");
process.env.DSH_HOME ??= join(root, "dsh");
mkdirSync(join(root, "claude"), { recursive: true });

const { parseClaudeRequest, claudeResponse } = await import("../src/agents/claude-requests.ts");
const { installHook, removeHook, hookStatus, hookCommand, settingsPath } = await import("../src/hooks-install.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { Requests } = await import("../src/requests.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { startServer } = await import("../src/server.ts");

const bash = {
  session_id: "s1",
  hook_event_name: "PermissionRequest",
  cwd: "C:\\work",
  tool_name: "Bash",
  tool_input: { command: "npm test", description: "Run the tests" },
  permission_suggestions: [{ type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] }],
};

test("a Bash request reads as a permission card with an always-allow rule", () => {
  const r = parseClaudeRequest(bash)!;
  assert.equal(r.kind, "permission");
  assert.equal(r.summary, "Run the tests");
  assert.equal(r.detail, "npm test");
  assert.equal(r.alwaysRule, "Bash(npm test:*)");
  assert.deepEqual(claudeResponse(r, { kind: "allow" }), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  assert.deepEqual((claudeResponse(r, { kind: "always" }) as any).hookSpecificOutput.decision.updatedPermissions, [bash.permission_suggestions[0]]);
  assert.match((claudeResponse(r, { kind: "deny", message: "use pnpm" }) as any).hookSpecificOutput.decision.message, /Their reply: use pnpm/);
});

test("questions are answered through updatedInput", () => {
  const r = parseClaudeRequest({
    session_id: "s1",
    tool_name: "AskUserQuestion",
    tool_input: { questions: [{ question: "Which stack?", header: "Stack", multiSelect: false, options: [{ label: "Go" }, { label: "TypeScript" }] }] },
  })!;
  assert.equal(r.kind, "question");
  const out = claudeResponse(r, { kind: "answer", answers: { "Which stack?": { selected: ["TypeScript"] } } }) as any;
  assert.equal(out.hookSpecificOutput.decision.behavior, "allow");
  assert.deepEqual(out.hookSpecificOutput.decision.updatedInput.answers, { "Which stack?": "TypeScript" });
  assert.equal(claudeResponse(r, { kind: "always" }), undefined);
});

test("plans can be approved with accept-edits, or sent back", () => {
  const r = parseClaudeRequest({ session_id: "s1", tool_name: "ExitPlanMode", tool_input: { plan: "# Add login\n1. form" } })!;
  assert.equal(r.kind, "plan");
  assert.equal(r.summary, "Add login");
  const ok = claudeResponse(r, { kind: "approve_plan", acceptEdits: true }) as any;
  assert.equal(ok.hookSpecificOutput.decision.updatedPermissions[0].mode, "acceptEdits");
  const back = claudeResponse(r, { kind: "keep_planning", message: "smaller steps" }) as any;
  assert.equal(back.hookSpecificOutput.decision.behavior, "deny");
});

test("installer adds one hook, keeps other settings, and removes cleanly", () => {
  const original = { theme: "auto", hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo done" }] }] } };
  writeFileSync(settingsPath(), JSON.stringify(original, null, 2));
  installHook();
  installHook(); // twice: still one entry
  const saved = JSON.parse(readFileSync(settingsPath(), "utf8"));
  assert.equal(saved.theme, "auto");
  assert.deepEqual(saved.hooks.Stop, original.hooks.Stop);
  assert.equal(saved.hooks.PermissionRequest.length, 1);
  assert.equal(saved.hooks.PermissionRequest[0].hooks[0].command, hookCommand());
  assert.equal(hookStatus().installed, true);
  removeHook();
  assert.deepEqual(JSON.parse(readFileSync(settingsPath(), "utf8")), original);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath() + ".agent-connector-backup", "utf8")), original);
});

test("installer refuses a settings file it cannot read", () => {
  writeFileSync(settingsPath(), "{ not json");
  assert.throws(() => installHook());
  assert.equal(readFileSync(settingsPath(), "utf8"), "{ not json");
  writeFileSync(settingsPath(), "{}");
});

test("conversation links resolve older keys directly and keep Codex visibility rules", async () => {
  const db = openDb(":memory:");
  const insert = db.prepare("INSERT INTO sessions (key, agent, session_id, updated_at, file) VALUES (?, ?, ?, ?, ?)");
  const old = "claude:old / + #?";
  insert.run(old, "claude", old.slice(7), 1, null);
  for (let n = 0; n < 300; n++) insert.run(`claude:${n}`, "claude", String(n), n + 2, null);
  const reviewer = join(root, "reviewer.jsonl");
  writeFileSync(reviewer, JSON.stringify({ type: "session_meta", payload: { thread_source: "guardian_review" } }));
  insert.run("codex:reviewer", "codex", "reviewer", 400, reviewer);
  mkdirSync(process.env.CODEX_HOME!, { recursive: true });
  writeFileSync(join(process.env.CODEX_HOME!, "external_agent_session_imports.json"), JSON.stringify({ records: [{ imported_thread_id: "import" }] }));
  insert.run("codex:import", "codex", "import", 401, null);
  const port = await freePort();
  const server = startServer({
    db,
    integrations: workbenchIntegrations(db),
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: root,
    dataDir: join(root, "links"),
    port,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}/api/sessions`;
  try {
    const list: SessionView[] = await (await fetch(base, wb())).json();
    assert.equal(
      list.some((s) => s.key === old),
      false,
    );
    const linked = async (key: string) => fetch(`${base}/${encodeURIComponent(key)}`, wb());
    assert.equal((await (await linked(old)).json()).key, old);
    assert.deepEqual(await (await linked(list[0].key)).json(), list[0]);
    for (const key of ["codex:reviewer", "codex:import", "claude:missing"]) assert.equal((await linked(key)).status, 404);
    assert.equal((await fetch(`${base}/%xx`, wb())).status, 400);
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
  }
});

test("hook → engine → decision → hook output, and the safety checks", async () => {
  const port = await freePort();
  const db = openDb(":memory:");
  const requests = new Requests();
  const server = startServer({
    db,
    integrations: workbenchIntegrations(db),
    engine: new Engine(db, []),
    requests,
    webDir: join(root, "web"),
    dataDir,
    port,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  try {
    // Changes need the key; a foreign host is refused outright.
    assert.equal((await fetch(`${base}/api/hooks/claude`, { method: "POST", body: "{}" })).status, 401);
    // (fetch will not send a custom Host header, so use http directly)
    const foreign = await new Promise<number>((ok, fail) =>
      get({ host: "127.0.0.1", port, path: "/api/v1/engine", headers: { host: "evil.example" } }, (r) => {
        r.resume();
        ok(r.statusCode ?? 0);
      }).on("error", fail),
    );
    assert.equal(foreign, 403);
    const post = (path: string, body: string) =>
      fetch(`${base}${path}`, { method: "POST", headers: { authorization: APP_BEARER, "content-type": "application/json" }, body });

    const originalSettings = readFileSync(settingsPath(), "utf8");
    for (const body of ["", "{", "null", "[]", "{}", JSON.stringify({ enabled: "false" })]) {
      const invalid = await post("/api/hooks/claude", body);
      assert.equal(invalid.status, 400, body);
      assert.equal(typeof (await invalid.json()).error, "string");
    }
    const oversized = await post("/api/hooks/claude", JSON.stringify({ enabled: true, padding: "x".repeat(4 * 1024 * 1024) }));
    assert.equal(oversized.status, 413);
    assert.match((await oversized.json()).error, /too large/);
    assert.equal(readFileSync(settingsPath(), "utf8"), originalSettings);

    const enabled = await post("/api/hooks/claude", JSON.stringify({ enabled: true }));
    assert.equal(enabled.status, 200);
    assert.equal((await enabled.json()).claude.installed, true);
    const missing = await post("/api/hooks/claude", "{}");
    assert.equal(missing.status, 400);
    assert.equal(hookStatus().installed, true);
    const disabled = await post("/api/hooks/claude", JSON.stringify({ enabled: false }));
    assert.equal(disabled.status, 200);
    assert.equal((await disabled.json()).claude.installed, false);

    // Run the real hook script the way Claude Code would.
    const hook = spawn(process.execPath, [resolve("hooks/claude-hook.mjs"), "--permission-hook", "claude"], {
      env: { ...process.env, AGENT_CONNECTOR_DATA: dataDir },
    });
    let stdout = "";
    hook.stdout.on("data", (c) => (stdout += c));
    const exited = new Promise<number>((ok) => hook.on("exit", (code) => ok(code ?? -1)));
    hook.stdin.end(JSON.stringify(bash));

    // The card appears…
    let cards: RequestView[] = [];
    for (let i = 0; i < 50 && !cards.length; i++) {
      await new Promise((ok) => setTimeout(ok, 50));
      cards = await (await fetch(`${base}/api/requests`, wb())).json();
    }
    assert.equal(cards.length, 1);
    assert.equal(cards[0].summary, "Run the tests");
    for (const field of ["input", "suggestions", "transcriptPath"]) assert.equal(Object.hasOwn(cards[0], field), false);

    // The hook can arrive before discovery indexes its session.
    const sessionKey = `${cards[0].agent}:${cards[0].sessionId}`;
    const linked = () => fetch(`${base}/api/sessions/${encodeURIComponent(sessionKey)}`, wb());
    const findSession = async () => {
      const sessions: SessionView[] = await (await fetch(`${base}/api/sessions`, wb())).json();
      return sessions.find((s) => s.key === sessionKey);
    };
    assert.equal(await findSession(), undefined);
    assert.equal((await linked()).status, 404);
    db.prepare("INSERT INTO sessions (key, agent, session_id, updated_at) VALUES (?, ?, ?, ?)").run("claude:s1", "claude", "s1", Date.now());
    assert.equal((await findSession())?.state, "waiting");
    assert.deepEqual(await (await linked()).json(), await findSession());

    const decisionPath = `/api/requests/${cards[0].id}/decision`;
    for (const decision of [
      null,
      { kind: "unknown" },
      { kind: "deny", message: 7 },
      { kind: "approve_plan", acceptEdits: "false" },
      { kind: "answer", answers: [] },
      { kind: "answer", answers: { Question: { selected: "TypeScript" } } },
      { kind: "answer", answers: { Question: { selected: [7] } } },
      { kind: "answer", answers: { Question: { custom: 7 } } },
    ]) {
      const invalid = await post(decisionPath, JSON.stringify(decision));
      assert.equal(invalid.status, 400, JSON.stringify(decision));
      assert.equal(typeof (await invalid.json()).error, "string");
    }
    const conflict = await post(decisionPath, JSON.stringify({ kind: "approve_plan", acceptEdits: false }));
    assert.equal(conflict.status, 409);
    assert.equal(requests.list()[0]?.id, cards[0].id);

    // …and the answer comes out of the hook.
    const res = await post(decisionPath, JSON.stringify({ kind: "allow" }));
    assert.equal(res.status, 200);
    assert.equal(await exited, 0);
    assert.deepEqual(JSON.parse(stdout), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    assert.equal((await (await fetch(`${base}/api/requests`, wb())).json()).length, 0);
    assert.equal((await findSession())?.state, "closed");
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("with the engine stopped, the hook prints nothing and lets Claude Code ask", async () => {
  const hook = spawn(process.execPath, [resolve("hooks/claude-hook.mjs"), "--permission-hook", "claude"], {
    env: { ...process.env, AGENT_CONNECTOR_DATA: join(root, "nowhere") },
  });
  let stdout = "";
  hook.stdout.on("data", (c) => (stdout += c));
  hook.stdin.end(JSON.stringify(bash));
  const code = await new Promise((ok) => hook.on("exit", ok));
  assert.equal(code, 0);
  assert.equal(stdout, "");
});

test("a request answered in the terminal: its card goes and the hook ends without an answer", async () => {
  const { answeredInTranscript } = await import("../src/agents/claude-settled.ts");
  const transcript = join(root, "session.jsonl");
  const now = Date.now();
  const use = (id: string, input: object, at = now) =>
    JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_use", id, name: "Bash", input }] } });
  const result = (id: string) =>
    JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  // An older identical call that was answered long ago must not count.
  writeFileSync(transcript, [use("old", bash.tool_input, now - 10 * 60_000), result("old"), use("t1", bash.tool_input)].join("\n") + "\n");
  assert.equal(answeredInTranscript(transcript, "Bash", bash.tool_input, now), false);

  const port = await freePort();
  const db = openDb(":memory:");
  const requests = new Requests();
  const server = startServer({
    db,
    integrations: workbenchIntegrations(db),
    engine: new Engine(db, []),
    requests,
    webDir: join(root, "web"),
    dataDir,
    port,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  try {
    const hook = spawn(process.execPath, [resolve("hooks/claude-hook.mjs"), "--permission-hook", "claude"], {
      env: { ...process.env, AGENT_CONNECTOR_DATA: dataDir },
    });
    let stdout = "";
    hook.stdout.on("data", (c) => (stdout += c));
    const exited = new Promise<number>((ok) => hook.on("exit", (code) => ok(code ?? -1)));
    hook.stdin.end(JSON.stringify({ ...bash, transcript_path: transcript }));
    let cards: any[] = [];
    for (let i = 0; i < 50 && !cards.length; i++) {
      await new Promise((ok) => setTimeout(ok, 50));
      cards = await (await fetch(`${base}/api/requests`, wb())).json();
    }
    assert.equal(cards.length, 1);
    assert.equal(cards[0].transcriptPath, undefined); // not shown to the page

    // The user answers in the terminal: Claude Code writes the tool's result.
    writeFileSync(transcript, readFileSync(transcript, "utf8") + result("t1") + "\n");
    assert.equal(await exited, 0);
    assert.equal(stdout, "");
    assert.equal((await (await fetch(`${base}/api/requests`, wb())).json()).length, 0);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("the same call made and settled moments before the request doesn't count as its answer", async () => {
  const { answeredInTranscript } = await import("../src/agents/claude-settled.ts");
  const transcript = join(root, "rewrite.jsonl");
  const now = Date.now();
  const input = { file_path: "C:\\work\\hi.txt", content: "hi" };
  const use = (id: string, at: number) =>
    JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_use", id, name: "Write", input }] } });
  const result = (id: string, at: number) =>
    JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  // hi.txt was written 20 s ago (and then deleted); now Claude asks to write it again.
  writeFileSync(transcript, [use("first", now - 20_000), result("first", now - 19_000)].join("\n") + "\n");
  assert.equal(answeredInTranscript(transcript, "Write", input, now), false);
  // The new call appears, still waiting…
  writeFileSync(transcript, readFileSync(transcript, "utf8") + use("second", now + 50) + "\n");
  assert.equal(answeredInTranscript(transcript, "Write", input, now), false);
  // …and is answered in the terminal.
  writeFileSync(transcript, readFileSync(transcript, "utf8") + result("second", now + 4000) + "\n");
  assert.equal(answeredInTranscript(transcript, "Write", input, now), true);
});

test("the page and its files are served 'don't store': each build's new file names would pile up in a cache", async () => {
  const web = join(root, "web-cache");
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>t</title>");
  writeFileSync(join(web, "assets", "main-abc123.js"), "console.log(1)");
  const db = openDb(":memory:");
  const port = await freePort();
  const server = startServer({
    db,
    integrations: workbenchIntegrations(db),
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: web,
    dataDir: join(root, "cache-links"),
    port,
  });
  await new Promise((ok) => server.once("listening", ok));
  try {
    for (const path of ["/", "/assets/main-abc123.js", "/some/route"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("cache-control"), "no-store", path);
      await res.arrayBuffer();
    }
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
  }
});
