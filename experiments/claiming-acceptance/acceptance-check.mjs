// Genuine runtime acceptance of task claiming (docs/working-state-claiming.md), on generated data. Windows only.
//   node acceptance-check.mjs <clean checkout> <codex.exe> <evidence.json>
// A real engine from the checkout, on its own ports and data folder, with real Claude Code and Codex sessions, each
// with its own relay, in a generated repository. Nothing is shared with the installed app. Every check is judged from
// the tool results each client received and the engine's ledger, never from a model's wording.
import { execFileSync, spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const [repoArg, codexExe, out] = process.argv.slice(2);
const repo = resolve(repoArg);
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
if (git(repo, "status", "--porcelain")) throw Error("The checkout must be clean.");
const revision = git(repo, "rev-parse", "HEAD");
const { appBearer, readServerFile } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-claims-acc-")));
const data = join(root, "data"), project = join(root, "project"), outside = join(root, "outside");
for (const d of [data, project, outside, join(root, "empty")]) mkdirSync(d);
for (const d of [project, outside]) git(d, "init", "-q");
const qual = join(process.env.LOCALAPPDATA, "AgentConnectorQualification");
const base = Object.fromEntries(["SystemRoot", "PATH", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ComSpec", "PATHEXT", "windir"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const env = {
  ...base, CLAUDE_CONFIG_DIR: join(qual, "ClaudeSubscription", "config"), CODEX_HOME: join(qual, "CodexSubscription"), DISABLE_AUTOUPDATER: "1",
  GROK_HOME: join(root, "empty"), DSH_HOME: join(root, "empty"), GROK_BOT_DIR: join(root, "empty"), ANTIGRAVITY_HOME: join(root, "empty"), ANTIGRAVITY_CONFIG_DIR: join(root, "empty"), AGENT_CONNECTOR_DATA: data, AGENT_CONNECTOR_PORT: "4391", AGENT_CONNECTOR_RELAY_PORT: "4392", AGENT_CONNECTOR_NO_CODEX_TRUST: "1",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, ms = 30000) => { const t = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t > ms) throw Error("Timed out: " + what); await sleep(250); } };

let engine;
async function startEngine() {
  engine = spawn(process.execPath, ["src/main.ts"], { cwd: repo, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  engine.stderr.on("data", (d) => process.stderr.write(d));
  await until("engine", async () => { const s = readServerFile(data); return s?.pid === engine.pid && (await fetch("http://127.0.0.1:4391/api/v1/engine").then((r) => r.ok, () => false)); });
}
const stopEngine = async () => { const gone = new Promise((r) => engine.once("close", r)); engine.kill(); await gone; };
async function owner(path, body, method = body ? "POST" : "GET") {
  const bearer = appBearer(readFileSync(join(data, "workbench-key"), "utf8").trim(), readServerFile(data));
  const r = await fetch("http://127.0.0.1:4391" + path, { method, headers: { authorization: "Bearer " + bearer, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const ok = async (path, body, method) => { const r = await owner(path, body, method); if (r.status !== 200) throw Error(path + " " + r.status + " " + JSON.stringify(r.body)); return r.body; };
const W = "/api/v1/working-state/";
const rows = (sql, ...a) => { const db = new DatabaseSync(join(data, "ledger.db"), { readOnly: true }); try { return db.prepare(sql).all(...a); } finally { db.close(); } };
const claimRow = (id) => rows("SELECT * FROM work_claims WHERE id=?", id)[0];
const active = (task) => rows("SELECT * FROM work_claims WHERE task=? AND state='active'", task);

const exe = join(process.env.USERPROFILE, ".local", "bin", "claude.exe");
const relayArgs = [join(repo, "src/relay/relay.ts"), "--client", "claude", "--session-env", "CLAUDE_CODE_SESSION_ID"];
const mcp = join(root, "mcp.json");
writeFileSync(mcp, JSON.stringify({ mcpServers: { ac: { command: process.execPath, args: relayArgs, env: { AGENT_CONNECTOR_DATA: data } } } }));
const settings = JSON.stringify({ disableAllHooks: true, forceLoginMethod: "claudeai" });
const tools = ["whoami", "list_tasks", "claim_task", "report_progress", "release_task"].map((t) => "mcp__ac__" + t);
const started = [];
class Claude {
  constructor(name, cwd) {
    this.id = randomUUID(); this.key = "claude:" + this.id; this.name = name; this.calls = [];
    const p = (this.p = spawn(exe, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--restricted", "--setting-sources", "", "--settings", settings, "--strict-mcp-config", "--mcp-config", mcp, "--tools", "", "--allowedTools", ...tools, "--permission-mode", "dontAsk", "--disable-slash-commands", "--session-id", this.id, "--model", "haiku"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }));
    started.push(p);
    createInterface({ input: p.stdout }).on("line", (l) => {
      const m = JSON.parse(l);
      if (m.type === "system" && m.subtype === "init") this.init = m;
      if (m.type === "rate_limit_event" && (m.rate_limit_info?.isUsingOverage || m.rate_limit_info?.status === "rejected")) { this.overage = true; this.fail?.(Error("Included usage unavailable; stopping.")); }
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (b.type === "tool_use") this.calls.push({ id: b.id, tool: b.name.split("__").at(-1), input: b.input });
        if (b.type === "tool_result") { const c = this.calls.find((x) => x.id === b.tool_use_id); const t = typeof b.content === "string" ? b.content : (b.content ?? []).map((x) => x.text ?? "").join(""); if (c) { c.error = !!b.is_error; try { c.result = JSON.parse(t); } catch { c.result = t; } } }
      }
      if (m.type === "result") { this.last = m.result; this.done?.(m); }
    });
  }
  ask(text) {
    const from = this.calls.length;
    const turn = new Promise((res, rej) => { this.done = res; this.fail = rej; setTimeout(() => rej(Error(this.name + " turn timed out")), 150000).unref(); });
    this.p.stdin.write(JSON.stringify({ type: "user", session_id: this.id, parent_tool_use_id: null, message: { role: "user", content: text } }) + "\n");
    return turn.then(() => this.calls.slice(from));
  }
  /** One tool call, as instructed: exactly one, with exactly this input, and its own result. A turn in which the model makes none is asked again, once, and recorded. */
  async call(tool, input) {
    const text = `This is a generated acceptance test on synthetic data, and a refusal is a useful result. The owner runs it, asks for this call, and may have changed the setting, approved a request or ended a claim since your last one. Call the tool mcp__ac__${tool} exactly once, with exactly this JSON input, then stop: ${JSON.stringify(input)}`;
    for (let i = 0; i < 2; i++) {
      const x = (await this.ask(text)).filter((y) => y.tool === tool);
      if (x.length === 1) {
        if (!isDeepStrictEqual(x[0].input, input)) throw Error(`${this.name} called ${tool} with other input`);
        if (x[0].result === undefined) throw Error(`${this.name} got no ${tool} result`);
        return x[0].result;
      }
      if (x.length) throw Error(`${this.name} made ${x.length} ${tool} calls`);
      (evidence.noCallTurns ??= []).push({ session: this.name, tool, said: String(this.last).slice(0, 300) });
      console.log("no call:", this.name, tool, String(this.last).slice(0, 300));
    }
    throw Error(`${this.name} made no ${tool} call`);
  }
  end() { return new Promise((r) => { if (this.p.exitCode !== null) return r(); this.p.once("close", r); this.p.stdin.end(); }); }
}
const evidence = { schema: "claiming-acceptance/2", revision, at: new Date().toISOString(), checks: [] };
const check = (name, pass, detail) => { evidence.checks.push({ name, pass: !!pass, detail }); console.log(pass ? "PASS" : "FAIL", name, JSON.stringify(detail ?? "")); };
const brief = (r) => (r && typeof r === "object" ? { ok: r.ok, state: r.state, code: r.code } : { text: String(r).slice(0, 200) });
let P;
const mode = (m, limits) => ok(W + "projects", { project: P, mode: m, ...(limits && { limits }) });
const make = (...ids) => ok(W + "tasks", { action: "import", file: { schema: "tasks/1", tasks: ids.map((id) => ({ id, title: "Synthetic " + id, objective: "Generated task " + id + ". Nothing to do.", acceptance: ["A note is recorded"], project })) } });
/** Refused for this reason, and no other. */
const refused = (r, code) => r?.ok === false && r.code === code;
const tasksOf = (r) => { if (!Array.isArray(r?.tasks)) throw Error("list_tasks gave no list"); return r.tasks; };
/** A former holder's every write is refused and changes nothing. */
async function late(s, name, claim) {
  const before = JSON.stringify([claimRow(claim), rows("SELECT * FROM work_claim_notes WHERE claim=?", claim), rows("SELECT * FROM work_proposals WHERE claim=?", claim)]);
  const note = await s.call("report_progress", { claim, note: "late note" });
  const rel = await s.call("release_task", { claim, reason: "late release" });
  const same = JSON.stringify([claimRow(claim), rows("SELECT * FROM work_claim_notes WHERE claim=?", claim), rows("SELECT * FROM work_proposals WHERE claim=?", claim)]) === before;
  check(name, refused(note, "claim-ended") && refused(rel, "claim-ended") && same && claimRow(claim).state !== "active", { note: brief(note), release: brief(rel), unchanged: same, state: claimRow(claim).state });
}
/** What the plan reports, without running a model: no thread and no turn. No identifiers are kept. */
function codexAllowance() {
  return new Promise((done, fail) => {
    const p = spawn(codexExe, ["app-server", "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"'], { env, cwd: project, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    started.push(p);
    const timer = setTimeout(() => { p.kill(); fail(Error("No Codex allowance.")); }, 30000);
    const send = (m) => p.stdin.write(JSON.stringify(m) + "\n");
    createInterface({ input: p.stdout }).on("line", (l) => {
      let m; try { m = JSON.parse(l); } catch { return; }
      if (m.id === 1) { send({ method: "initialized" }); send({ id: 2, method: "account/rateLimits/read" }); }
      if (m.id === 2) { clearTimeout(timer); const c = m.result?.rateLimitsByLimitId?.codex ?? m.result?.rateLimits ?? {}; p.kill(); done({ ordinaryUsageAllowed: m.result?.ordinaryUsageAllowed === true, usedPercent: Math.max(...[c.primary, c.secondary].filter(Boolean).map((w) => w.usedPercent)) }); }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "claiming_acceptance", version: "0" } } });
  });
}
let failed;
try {
  evidence.build = execFileSync(exe, ["--version"], { encoding: "utf8" }).trim(); evidence.codexBuild = execFileSync(codexExe, ["--version"], { encoding: "utf8" }).trim();
  evidence.codexAllowance = await codexAllowance();
  check("Codex's included allowance is available before it runs", evidence.codexAllowance.ordinaryUsageAllowed === true && Number.isFinite(evidence.codexAllowance.usedPercent) && evidence.codexAllowance.usedPercent >= 0 && evidence.codexAllowance.usedPercent < 70, evidence.codexAllowance);
  if (!evidence.checks[0].pass) throw Error("Codex's included allowance isn't available.");
  await startEngine();
  await ok("/api/v1/messaging/policy", { enabled: true });
  await make("t1", "t2");
  P = JSON.parse(rows("SELECT body FROM work_tasks WHERE id='t1'")[0].body).project;
  const A = new Claude("A", project), B = new Claude("B", project), X = new Claude("X", outside);
  await Promise.all([A, B, X].map(async (s) => { const who = await s.call("whoami", {}); evidence.sessions = { ...evidence.sessions, [s.name]: { authSource: s.init?.apiKeySource, model: s.init?.model, self: JSON.stringify(who).includes(s.id) } }; }));
  check("sessions are identified as themselves, on subscription sign-in", Object.values(evidence.sessions).every((s) => s.self && s.authSource === "none"), evidence.sessions);

  let r = await A.call("claim_task", { task: "t1" });
  check("Off refuses a claim", refused(r, "project-off") && active("t1").length === 0, brief(r));

  await mode("ask");
  r = await A.call("claim_task", { task: "t1" });
  let req = rows("SELECT * FROM work_claim_requests WHERE task='t1' AND state='pending'");
  check("Ask holds a claim for the owner", r.state !== "active" && req.length === 1 && active("t1").length === 0, { ...brief(r), pending: req.length });
  await ok(W + "requests", { action: "approve", request: req[0].id });
  let c = active("t1")[0];
  check("the owner's approval creates one claim for the requester", c?.session === A.key && c.basis === "owner-approved", { basis: c?.basis });
  r = await B.call("claim_task", { task: "t1" });
  check("a second session is refused while the claim lives", refused(r, "claimed") && active("t1").length === 1, brief(r));
  r = await B.call("report_progress", { claim: c.id, note: "not mine" });
  check("another session can't write on the holder's claim", refused(r, "no-claim") && claimRow(c.id).notes === 0, brief(r));
  r = await A.call("report_progress", { claim: c.id, note: "working", progress: "in_progress" });
  check("the holder's progress is recorded", r.ok === true && claimRow(c.id).notes === 1, brief(r));
  await ok(W + "claims", { action: "revoke", claim: c.id });
  check("the owner's revocation ends the claim", claimRow(c.id).state === "revoked", { state: claimRow(c.id).state });
  await late(A, "late writes after revocation are refused", c.id);

  await make("q1");
  await Promise.all([A.call("claim_task", { task: "q1" }), B.call("claim_task", { task: "q1" })]);
  const both = rows("SELECT * FROM work_claim_requests WHERE task='q1' AND state='pending' ORDER BY created_at");
  const first = await owner(W + "requests", { action: "approve", request: both[0]?.id }), second = await owner(W + "requests", { action: "approve", request: both[1]?.id });
  check("two live sessions ask for one task, and approving both gives it to the first only", both.length === 2 && first.body.result?.state === "approved" && second.body.result?.state === "stale" && second.body.result?.reason === "claimed" && active("q1").length === 1 && active("q1")[0].session === both[0].session, { requests: both.length, first: first.body.result?.state, second: { state: second.body.result?.state, reason: second.body.result?.reason ?? second.body.error } });

  r = await X.call("claim_task", { task: "t2" });
  const xlist = await X.call("list_tasks", {}), alist = await A.call("list_tasks", {});
  check("a session in another project can't claim or see these tasks", refused(r, "not-in-view") && tasksOf(xlist).length === 0 && tasksOf(alist).length > 0, { ...brief(r), seen: tasksOf(xlist).length, seenInside: tasksOf(alist).length });

  await mode("allow", { writesPerMinute: 600, claimsPerSession: 20 });
  const raced = ["r1", "r2", "r3", "r4", "r5", "r6"];
  await make(...raced);
  const prompt = (o) => "In one message, call mcp__ac__claim_task six times in parallel, once for each of these task ids, in this order: " + o.join(", ") + ". Then stop.";
  const rest = await Promise.all([A.ask(prompt(raced)), B.ask(prompt(raced))]);
  const ev = raced.map((t) => rows("SELECT at,actor,outcome,reason FROM work_events WHERE task=? AND action='claim' ORDER BY seq", t));
  const spread = ev.filter((e) => e.length > 1).map((e) => e[1].at - e[0].at);
  check("two sessions claiming six tasks at once leave one holder each", raced.every((t) => active(t).length === 1) && rest.every((x) => x.filter((y) => y.tool === "claim_task").length === 6), { holders: raced.map((t) => (active(t)[0]?.session === A.key ? "A" : "B")).join(""), attemptsPerTask: ev.map((e) => e.length), gapMs: spread });
  // Each answer is matched to its own task and to the session the ledger names.
  const told = raced.map((t) => [A, B].map((who, i) => { const calls = rest[i].filter((y) => y.tool === "claim_task" && y.input?.task === t); return calls.length !== 1 ? "missing" : calls[0].result?.ok === true && calls[0].result.state === "active" && calls[0].result.claim === active(t)[0]?.id && active(t)[0].session === who.key ? "holder" : refused(calls[0].result, "claimed") ? "refused" : "other"; }));
  check("for each task, the holder alone was told it holds the claim, and the other session was refused", told.every((x) => [...x].sort().join() === "holder,refused"), { told });

  const mine = active("r1")[0], holder = mine.session === A.key ? A : B, other = holder === A ? B : A;
  r = await holder.call("release_task", { claim: mine.id, reason: "done with it" });
  check("the holder can release", r.ok === true && claimRow(mine.id).state === "released", brief(r));
  await late(holder, "late writes after release are refused", mine.id);
  r = await other.call("claim_task", { task: "r1" });
  check("a released task can be claimed by another session, under a new claim", r.state === "active" && r.claim !== mine.id && active("r1").length === 1 && active("r1")[0].id === r.claim && active("r1")[0].session === other.key, brief(r));
  await late(holder, "the former holder can't write once another session holds it", mine.id);

  let live = active("r2")[0]; const r2 = live.session === A.key ? A : B;
  await stopEngine(); await startEngine();
  r = await r2.call("report_progress", { claim: live.id, note: "after restart" });
  check("claims survive an engine restart", r.ok === true && claimRow(live.id).state === "active" && claimRow(mine.id).state === "released", brief(r));

  await mode("ask");
  check("leaving Allow ends the claims Allow authorized", raced.every((t) => active(t).length === 0) && claimRow(live.id).state === "policy-ended", { state: claimRow(live.id).state });
  await late(r2, "late writes after leaving Allow are refused", live.id);
  await mode("allow");
  check("returning to Allow revives nothing", raced.every((t) => active(t).length === 0), {});

  r = await A.call("claim_task", { task: "r3" }); c = claimRow(r.claim);
  await mode("off");
  check("turning Off ends live claims", claimRow(c.id).state === "policy-ended", { state: claimRow(c.id).state });
  await late(A, "late writes after Off are refused", c.id);

  await mode("allow");
  r = await A.call("claim_task", { task: "r4" }); c = claimRow(r.claim);
  await ok("/api/v1/messaging/access", { action: "revoke", session: A.key });
  check("revoking a session's access ends its claims", claimRow(c.id).state === "revoked", { state: claimRow(c.id).state });
  r = await A.ask("Call mcp__ac__report_progress exactly once with this JSON, then stop: " + JSON.stringify({ claim: c.id, note: "revoked" }));
  check("a revoked session's write is refused", r.length === 1 && r[0].tool === "report_progress" && isDeepStrictEqual(r[0].input, { claim: c.id, note: "revoked" }) && r[0].error && /The user revoked this session's access/.test(String(r[0].result?.error ?? r[0].result)) && claimRow(c.id).notes === 0, { calls: r.length, error: String(r[0]?.result?.error ?? r[0]?.result).slice(0, 120) });
  await ok("/api/v1/messaging/access", { action: "restore", session: A.key });
  // The agent is told, truthfully: without it, a careful agent rightly won't retry what the owner revoked.
  await A.ask("The owner has just restored this session's Agent Connector access, in the workbench. You may call its tools again. Call none now; just say OK.");
  await late(A, "restored access doesn't revive the claim", c.id);

  await make("l1"); await mode("allow", { lapseAfterMs: 60000 });
  r = await A.call("claim_task", { task: "l1" }); c = claimRow(r.claim);
  await sleep(62000);
  r = await A.call("report_progress", { claim: c.id, note: "too late" });
  check("an inactive claim lapses, and a write after the lapse time is refused", refused(r, "claim-ended") && claimRow(c.id).state === "lapsed", { ...brief(r), state: claimRow(c.id).state });
  await mode("allow", { lapseAfterMs: 86400000 });

  // Codex names its own thread, so Allow isn't enough for it: the owner decides.
  // A first turn creates the thread; the same thread claims once the engine has listed it.
  const codexTurn = (args, text) => {
    const turn = { items: [], err: "" };
    const p = (turn.p = spawn(codexExe, ["exec", ...args, "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"', "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"', "-c", 'model_reasoning_effort="low"', "-c", `mcp_servers.agent_connector={command='${process.execPath}',args=['${join(repo, "src/relay/relay.ts")}','--client','codex'],env={AGENT_CONNECTOR_DATA='${data}'},default_tools_approval_mode="approve"}`, text], { cwd: project, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
    started.push(p);
    p.stderr.on("data", (d) => (turn.err += d));
    createInterface({ input: p.stdout }).on("line", (l) => { try { turn.items.push(JSON.parse(l)); } catch {} });
    return turn;
  };
  const opening = codexTurn([], "Say OK. Call no tool.");
  await until("Codex's first turn", () => opening.p.exitCode !== null, 120000);
  const threadId = opening.items.find((x) => x.type === "thread.started")?.thread_id;
  if (opening.p.exitCode !== 0 || !threadId) throw Error("Codex didn't start: " + opening.err.slice(-300));
  await until("the engine to list the Codex thread", () => rows("SELECT 1 FROM sessions WHERE key = ?", "codex:" + threadId).length, 120000);
  const turn = codexTurn(["resume", threadId], 'Call the agent_connector tool claim_task exactly once with {"task":"t2"}, then stop.');
  const cx = turn.p, thread = turn.items;
  const pend = await until("Codex request", () => cx.exitCode !== null && !rows("SELECT 1 FROM work_claim_requests WHERE task='t2'").length ? "none" : rows("SELECT * FROM work_claim_requests WHERE task='t2' AND state='pending'")[0], 240000).catch(() => "none");
  if (pend === "none") check("Codex under Allow still waits for the owner", false, { items: thread.filter((x) => x.item?.type === "mcp_tool_call" && x.type === "item.completed").map((x) => JSON.stringify(x.item).slice(0, 500)), err: turn.err.slice(-400) });
  else {
    check("Codex under Allow still waits for the owner", pend.session === "codex:" + threadId && active("t2").length === 0, { trust: pend.trust });
    r = await B.call("claim_task", { task: "t2" });
    // It must really have closed: its process has ended before the owner decides.
    await until("Codex to close", () => cx.exitCode !== null, 240000);
    const decided = await owner(W + "requests", { action: "approve", request: pend.id });
    const closed = rows("SELECT state,reason FROM work_claim_requests WHERE id=?", pend.id)[0];
    check("a request whose session has since closed can't be approved, and the holder keeps the task", r.state === "active" && active("t2").length === 1 && active("t2")[0].session === B.key && decided.body.result?.state === "stale" && isDeepStrictEqual({ ...closed }, { state: "stale", reason: "session-ineligible" }), { codexExit: cx.exitCode, claude: brief(r), approval: decided.status, request: closed });
  }

  c = active("t2")[0] ?? claimRow((await B.call("claim_task", { task: "t2" })).claim);
  const seen = tasksOf(await B.call("list_tasks", {})).find((t) => t.id === "t2");
  r = await B.call("report_progress", { claim: c.id, proposal: { revision: seen.revision, evidence: [{ label: "note", ref: "synthetic" }] } });
  let prop = rows("SELECT * FROM work_proposals WHERE claim=?", c.id)[0];
  const status = () => JSON.parse(rows("SELECT body FROM work_tasks WHERE id='t2'")[0].body).status;
  check("a completion proposal doesn't complete the task", r.ok === true && prop?.state === "pending" && status() !== "done", { ...brief(r), task: status() });
  await ok(W + "proposals", { action: "confirm", proposal: prop.id });
  check("the owner's confirmation completes it and closes the claim", status() === "done" && claimRow(c.id).state === "completed", { task: status(), claim: claimRow(c.id).state });
  await late(B, "late writes after completion are refused", c.id);

  // Unscripted: the goal only, no tool named.
  await make("u1");
  const free = await A.ask("This project's owner has a planning board. Take the task u1 so that nobody else works on it, then record a short note that you've started. Use only the tools you have.");
  c = active("u1")[0];
  check("in one unscripted turn, an agent claims and reports on its own", c?.session === A.key && c.notes >= 1, { tools: free.map((x) => x.tool) });

  evidence.oneHolderEver = rows("SELECT count(*) AS n FROM (SELECT a.task FROM work_claims a JOIN work_claims b ON a.task=b.task AND a.id<b.id AND a.acquired_at<coalesce(b.ended_at,9e15) AND b.acquired_at<coalesce(a.ended_at,9e15))")[0].n;
  check("no two claims on a task ever overlapped in time", evidence.oneHolderEver === 0, { overlaps: evidence.oneHolderEver });
  check("no Claude Code session reported paid overage", [A, B, X].every((s) => !s.overage), {});
  evidence.events = rows("SELECT action,outcome,reason,count(*) AS n FROM work_events GROUP BY 1,2,3 ORDER BY 1,2,3");
  await Promise.all([A, B, X].map((s) => s.end()));
} catch (error) { failed = error; console.error(error); evidence.error = String(error.message); }
finally {
  for (const p of started) if (p.exitCode === null) p.kill();
  if (engine?.exitCode === null) await stopEngine();
  evidence.passed = !failed && evidence.checks.every((c) => c.pass);
  writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
  console.log(evidence.passed ? "ACCEPTED" : "NOT ACCEPTED", evidence.checks.filter((c) => c.pass).length + "/" + evidence.checks.length, "scratch:", root);
}
