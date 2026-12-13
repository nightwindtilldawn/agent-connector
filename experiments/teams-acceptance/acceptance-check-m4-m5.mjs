// Genuine runtime acceptance of Shared Working State increment 3, milestones 4 and 5: offers, reservations and
// structured blockers, and reviews with the owner-after-review policy (docs/working-state-teams.md §4, §5, §7), on
// generated data. Windows only.
//   node acceptance-check-m4-m5.mjs <clean checkout> <codex.exe> <evidence.json>
// A real engine from the checkout, on its own ports and data folder, with real Claude Code and Codex sessions, each
// with its own relay, in a generated repository. The engine, ports, ledger and repositories are private to the run;
// the two harnesses use their persistent qualification profiles. Every check is judged from the tool results each
// client received and the engine's ledger, never from a model's wording. The setup and the session helpers are those
// of acceptance-check.mjs, which accepted milestones 1 to 3.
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

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-teams45-acc-")));
const data = join(root, "data"), project = join(root, "project"), outside = join(root, "outside");
for (const d of [data, project, outside, join(root, "empty")]) mkdirSync(d);
for (const d of [project, outside]) git(d, "init", "-q");
const qual = join(process.env.LOCALAPPDATA, "AgentConnectorQualification");
const base = Object.fromEntries(["SystemRoot", "PATH", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ComSpec", "PATHEXT", "windir"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const env = {
  ...base, CLAUDE_CONFIG_DIR: join(qual, "ClaudeSubscription", "config"), CODEX_HOME: join(qual, "CodexSubscription"), DISABLE_AUTOUPDATER: "1",
  GROK_HOME: join(root, "empty"), DSH_HOME: join(root, "empty"), ANTIGRAVITY_HOME: join(root, "empty"), GROK_BOT_DIR: join(root, "empty"), AGENT_CONNECTOR_DATA: data, AGENT_CONNECTOR_PORT: "4391", AGENT_CONNECTOR_RELAY_PORT: "4392", AGENT_CONNECTOR_NO_CODEX_TRUST: "1",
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
const tools = ["whoami", "list_tasks", "claim_task", "report_progress", "release_task", "assign_task", "review_task", "get_guidelines"].map((t) => "mcp__ac__" + t);
const started = [];
class Claude {
  constructor(name, cwd) {
    this.id = randomUUID(); this.key = "claude:" + this.id; this.name = name; this.calls = []; this.rateEvents = 0;
    const p = (this.p = spawn(exe, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--restricted", "--setting-sources", "", "--settings", settings, "--strict-mcp-config", "--mcp-config", mcp, "--tools", "", "--allowedTools", ...tools, "--permission-mode", "dontAsk", "--disable-slash-commands", "--session-id", this.id, "--model", "haiku"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }));
    started.push(p);
    createInterface({ input: p.stdout }).on("line", (l) => {
      const m = JSON.parse(l);
      if (m.type === "system" && m.subtype === "init") this.init = m;
      if (m.type === "rate_limit_event") this.rateEvents++;
      if (m.type === "rate_limit_event" && (m.rate_limit_info?.isUsingOverage || m.rate_limit_info?.status === "rejected")) { this.overage = true; this.fail?.(Error("Included usage unavailable; stopping.")); }
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (b.type === "tool_use") this.calls.push({ id: b.id, name: b.name, tool: b.name.split("__").at(-1), input: b.input });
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
      const x = (await this.ask(text)).filter((y) => y.name === "mcp__ac__" + tool);
      if (x.length === 1) {
        if (!isDeepStrictEqual(x[0].input, input)) throw Error(`${this.name} called ${tool} with other input`);
        if (x[0].result === undefined) throw Error(`${this.name} got no ${tool} result`);
        if (x[0].error) throw Error(`${this.name}'s ${tool} call failed: ${JSON.stringify(x[0].result).slice(0, 200)}`);
        return x[0].result;
      }
      if (x.length) throw Error(`${this.name} made ${x.length} ${tool} calls`);
      (evidence.noCallTurns ??= []).push({ session: this.name, tool, said: clean(String(this.last).slice(0, 300)) });
      console.log("no call:", this.name, tool, String(this.last).slice(0, 300));
    }
    throw Error(`${this.name} made no ${tool} call`);
  }
  end() { return new Promise((r) => { if (this.p.exitCode !== null) return r(); this.p.once("close", r); this.p.stdin.end(); }); }
}
const evidence = { schema: "teams-acceptance-m4-m5/1", revision, at: new Date().toISOString(), checks: [] };
// What is kept never names this machine's folders: the generated root and the home folder are replaced.
const clean = (v) => { let s = JSON.stringify(v ?? null); for (const [path, as] of [[root, "<generated>"], [process.env.USERPROFILE, "<home>"]]) s = s.split(JSON.stringify(path).slice(1, -1)).join(as); return JSON.parse(s); };
const check = (name, pass, detail) => { detail = clean(detail); evidence.checks.push({ name, pass: !!pass, detail }); console.log(pass ? "PASS" : "FAIL", name, JSON.stringify(detail ?? "")); };
const brief = (r) => (r && typeof r === "object" ? { ok: r.ok, state: r.state, code: r.code } : { text: String(r).slice(0, 200) });
let P;
const mode = (m, limits) => ok(W + "projects", { project: P, mode: m, ...(limits && { limits }) });
const make = (...ids) => ok(W + "tasks", { action: "import", file: { schema: "tasks/1", tasks: ids.map((id) => ({ id, title: "Synthetic " + id, objective: "Generated task " + id + ". Nothing to do.", acceptance: ["A note is recorded", "The owner can read the result"], project })) } });
/** Refused for this reason, and no other. */
const refused = (r, code) => r?.ok === false && r.code === code;
const tasksOf = (r) => { if (!Array.isArray(r?.tasks)) throw Error("list_tasks gave no list"); return r.tasks; };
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
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "teams_acceptance_m4_m5", version: "0" } } });
  });
}
const G = W + "guidelines", DSG = W + "designations", ACCESS = "/api/v1/messaging/access";
const des = (where, ...a) => rows("SELECT * FROM work_designations WHERE " + where + " ORDER BY created_at, id", ...a);
/** The live designations as the ledger holds them: what a transition must leave, end or not revive. */
const byId = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));
const live = () => byId(des("state='live'").map((d) => ({ id: d.id, role: d.role, session: d.session, project: d.project })));
const sameLive = (expected) => isDeepStrictEqual(live(), byId(expected));
const candidates = async () => (await ok(DSG + "/candidates?project=" + encodeURIComponent(P))).candidates.map((c) => c.session);
const designate = (session, role) => owner(DSG, { action: "designate", project: P, session, role });
const actionOf = (list, id, action) => (list.designations ?? []).find((d) => d.id === id)?.actions.find((a) => a.action === action);
const shownIds = (list) => (list.designations ?? []).map((d) => d.id).sort();

// Each Codex turn is a new process with a new relay, and so a new grant. The engine keeps at most two live grants for a
// session, and one can be replaced a minute after its last use (src/messaging/grants.ts), so a third turn waits for that.
const codexEnds = [];
const codexReady = async () => { const wait = codexEnds.length >= 2 ? codexEnds.at(-2) + 62000 - Date.now() : 0; if (wait > 0) await sleep(wait); };
const codexTurn = (args, text) => {
  const turn = { items: [], err: "" };
  const p = (turn.p = spawn(codexExe, ["exec", ...args, "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"', "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"', "-c", 'model_reasoning_effort="low"', "-c", `mcp_servers.agent_connector={command='${process.execPath}',args=['${join(repo, "src/relay/relay.ts")}','--client','codex'],env={AGENT_CONNECTOR_DATA='${data}'},default_tools_approval_mode="approve"}`, text], { cwd: project, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
  started.push(p);
  p.stderr.on("data", (d) => (turn.err += d));
  createInterface({ input: p.stdout }).on("line", (l) => { try { turn.items.push(JSON.parse(l)); } catch {} });
  /** This turn's calls of one tool, as Codex reported them: the server, the arguments, the status and the result it received. */
  turn.calls = (tool) => turn.items.filter((x) => x.type === "item.completed" && x.item?.type === "mcp_tool_call" && x.item.tool === tool).map((x) => { const t = (x.item.result?.content ?? []).map((c) => c.text ?? "").join(""); let result; try { result = JSON.parse(t); } catch { result = { text: t.slice(0, 300) }; } return { server: x.item.server, arguments: x.item.arguments, status: x.item.status, result }; });
  /** Exactly `n` calls of `tool` in this turn, each on Agent Connector's server, completed, with exactly `input`: their results, else null. */
  turn.results = (tool, input, n = 1) => { const c = turn.calls(tool); return c.length === n && c.every((x) => x.server === "agent_connector" && x.status === "completed" && isDeepStrictEqual(x.arguments, input)) ? c.map((x) => x.result) : null; };
  /** What a check keeps about this turn's calls of `tool`, so the record shows what was compared. */
  turn.shape = (tool) => turn.calls(tool).map((x) => ({ server: x.server, status: x.status, arguments: x.arguments }));
  turn.thread = () => turn.items.find((x) => x.type === "thread.started")?.thread_id;
  turn.ended = () => until("a Codex turn to end", () => p.exitCode !== null, 240000).then((v) => { codexEnds.push(Date.now()); return v; });
  return turn;
};
let threadId;
/**
 * Whether a resumed turn was the Codex thread under test, acting through its own relay: the process ended well, any
 * thread id it announced is that thread's, and its one whoami call, on Agent Connector's server, was answered with
 * that thread as the session. The answer comes from the engine, which identifies the caller itself.
 */
const asThread = (turn) => { const who = turn.results("whoami", {})?.[0]; return turn.p.exitCode === 0 && (turn.thread() === undefined || turn.thread() === threadId) && who?.agent === "codex" && who.sessionId === threadId; };
const threadShape = (turn) => ({ exit: turn.p.exitCode, announcedThread: turn.thread() === undefined ? "none" : turn.thread() === threadId, whoami: turn.shape("whoami"), isThread: turn.results("whoami", {})?.[0]?.sessionId === threadId });
const WHO = "First call the agent_connector tool whoami exactly once. ";

const OFF = W + "offers", PROP = W + "proposals", REQ = W + "requests";
const LIMITS = { writesPerMinute: 600, claimsPerSession: 10, pendingOffersPerLeader: 10, heldOffersPerLeader: 3, offerExpiresAfterMs: 24 * 60 * 60_000 };
const project_ = (change) => ok(W + "projects", { project: P, ...change });
const offerRow = (id) => rows("SELECT * FROM work_offers WHERE id=?", id)[0];
const reviewRow = (id) => rows("SELECT * FROM work_reviews WHERE id=?", id)[0];
const proposalOf = (claim) => rows("SELECT * FROM work_proposals WHERE claim=? AND state='pending'", claim)[0];
const count = (sql, ...a) => Number(rows(sql, ...a)[0].n);
const card = async (id) => (await ok(W + "board")).tasks.find((t) => t.id === id);
const status = (id) => JSON.parse(rows("SELECT body FROM work_tasks WHERE id=?", id)[0].body).status;
const revisionOf = (id) => rows("SELECT revision FROM work_tasks WHERE id=?", id)[0].revision;
const listed = async (s, id) => tasksOf(await s.call("list_tasks", {})).find((t) => t.id === id);
const offerTo = async (task, session) => (await ok(OFF, { action: "offer", task, revision: revisionOf(task), session })).result;
const decideOffer = async (offer, action) => (await ok(OFF, { action, offer })).result;
const confirm = async (proposal, action = "confirm") => (await ok(PROP, { action, proposal })).result;
const role = async (session, name) => { const r = await designate(session, name); if (r.status !== 200) throw Error("designate " + name + ": " + JSON.stringify(r.body)); return r.body.result.designation; };
const LINKS = [{ label: "note", ref: "synthetic-1" }];
/** A session claims a task and proposes its completion with a full completion report; returns the claim and the proposal. */
const finish = async (s, task) => {
  const claim = active(task).find((c) => c.session === s.key) ?? claimRow((await s.call("claim_task", { task })).claim);
  if (!claim) throw Error(s.name + " doesn't hold " + task);
  const revision = revisionOf(task);
  const r = await s.call("report_progress", { claim: claim.id, proposal: { revision, evidence: LINKS, report: { revision, criteria: [{ index: 0, status: "met", evidence: [0] }, { index: 1, status: "not-applicable", reason: "Synthetic task: there is no result to read." }] } } });
  const p = proposalOf(claim.id);
  if (r.ok !== true || !p) throw Error(s.name + " couldn't propose " + task + ": " + JSON.stringify(r).slice(0, 200));
  return { claim: claim.id, proposal: p.id };
};
const before = { messages: 0, pairs: 0 };

let failed;
const sessions = [];
try {
  evidence.build = execFileSync(exe, ["--version"], { encoding: "utf8" }).trim(); evidence.codexBuild = execFileSync(codexExe, ["--version"], { encoding: "utf8" }).trim();
  evidence.codexAllowance = await codexAllowance();
  check("Codex's included allowance is available before it runs", evidence.codexAllowance.ordinaryUsageAllowed === true && Number.isFinite(evidence.codexAllowance.usedPercent) && evidence.codexAllowance.usedPercent >= 0 && evidence.codexAllowance.usedPercent < 70, evidence.codexAllowance);
  if (!evidence.checks[0].pass) throw Error("Codex's included allowance isn't available.");
  await startEngine();
  await ok("/api/v1/messaging/policy", { enabled: true });
  await make("o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9", "r1", "r2", "r3");
  P = JSON.parse(rows("SELECT body FROM work_tasks WHERE id='o1'")[0].body).project;
  const A = new Claude("A", project), B = new Claude("B", project), L = new Claude("L", project), R = new Claude("R", project);
  sessions.push(A, B, L, R);
  await Promise.all(sessions.map(async (s) => { const who = await s.call("whoami", {}); evidence.sessions = { ...evidence.sessions, [s.name]: { authSource: s.init?.apiKeySource, model: s.init?.model, self: who.agent === "claude" && who.sessionId === s.id } }; }));
  check("sessions are identified as themselves, on subscription sign-in", Object.values(evidence.sessions).every((s) => s.self && s.authSource === "none"), evidence.sessions);
  const firstContact = (await ok("/api/v1/messaging/policy")).policy?.firstContactApproval;
  check("first-contact approval is on, as it is by default", firstContact === true, { firstContact });

  // ---- M4 under Ask: an offer reserves and approves nothing ----
  await project_({ mode: "ask", limits: LIMITS });
  let o = await offerTo("o1", B.key);
  let shown = await card("o1");
  check("M4: the owner's offer is pending at once and reserves the task for that session", o.state === "pending" && offerRow(o.offer)?.maker === "owner" && shown.reservedFor === B.key && shown.offers?.[0]?.id === o.offer, { state: o.state, reserved: shown.reservedFor === B.key });
  let mine = await listed(B, "o1"), theirs = await listed(A, "o1");
  check("M4: the offered session sees the offer; another session sees only that the task is reserved", mine.offer?.id === o.offer && theirs.offer === undefined && theirs.reservedForAnotherSession === true && mine.reservedForAnotherSession === undefined, { offered: mine.offer?.id === o.offer, other: { offer: theirs.offer ?? null, reserved: theirs.reservedForAnotherSession } });
  let r = await A.call("claim_task", { task: "o1" });
  const askedA = r.request ? await ok(REQ, { action: "approve", request: r.request }) : null;
  check("M4: under Ask another session's request can wait, and approving it while the task is reserved makes no claim", r.ok === true && !r.claim && askedA?.result?.state === "stale" && askedA.result.reason === "reserved" && active("o1").length === 0, { ...brief(r), decided: askedA?.result });
  r = await B.call("claim_task", { task: "o1", offer: o.offer });
  check("M4: under Ask accepting an offer still waits for the owner: no claim yet, and the offer stays pending", r.ok === true && !r.claim && !!r.request && active("o1").length === 0 && offerRow(o.offer).state === "pending", { ...brief(r), offer: offerRow(o.offer).state });
  const askedB = r.request ? await ok(REQ, { action: "approve", request: r.request }) : null;
  let c1 = active("o1")[0];
  check("M4: the owner's approval makes the claim and accepts the offer together", askedB?.result?.state === "approved" && c1?.session === B.key && c1.basis === "owner-approved" && offerRow(o.offer).state === "accepted" && offerRow(o.offer).claim === c1.id && (await card("o1")).reservedFor == null, { decided: askedB?.result?.state, basis: c1?.basis, offer: offerRow(o.offer).state });

  // ---- M4 under Allow ----
  await project_({ mode: "allow" });
  o = await offerTo("o2", A.key);
  r = await B.call("claim_task", { task: "o2" });
  check("M4: under Allow a claim of a task reserved for another session is refused", refused(r, "reserved") && active("o2").length === 0, brief(r));
  r = await A.call("claim_task", { task: "o2", offer: o.offer });
  check("M4: the offered session accepts by naming the offer, and holds the task at once", r.ok === true && active("o2")[0]?.id === r.claim && active("o2")[0].session === A.key && offerRow(o.offer).state === "accepted", { ...brief(r), offer: offerRow(o.offer).state });
  r = await owner(OFF, { action: "offer", task: "o7", revision: 1, session: "claude:" + randomUUID() });
  check("M4: a session its agent doesn't list can't be offered a task", r.status === 409 && count("SELECT count(*) AS n FROM work_offers WHERE task='o7'") === 0, { status: r.status, error: r.body.error });

  // ---- M4: a designated session's offers ----
  const dL = await role(L.key, "leader");
  r = await L.call("assign_task", { designation: dL, task: "o3", revision: 1, to: A.key });
  check("M4: a designation that grants offering offers nothing while the project's offers are the owner's alone", refused(r, "owner-only") && count("SELECT count(*) AS n FROM work_offers WHERE task='o3'") === 0, brief(r));
  await project_({ offers: "designated" });
  before.pairs = count("SELECT count(*) AS n FROM agent_pair_approvals");
  r = await L.call("assign_task", { designation: dL, task: "o3", revision: 1, to: A.key });
  const o3 = r.offer;
  mine = await listed(A, "o3");
  shown = await card("o3");
  check("M4: a first-contact offer by a designated session is held for the owner: it reserves nothing and the offered session doesn't see it", r.ok === true && r.state === "held" && offerRow(o3)?.state === "held" && offerRow(o3).designation === dL && shown.reservedFor == null && mine.offer === undefined && mine.reservedForAnotherSession === undefined, { ...brief(r), reserved: shown.reservedFor ?? null, seenByOffered: mine.offer ?? null });
  let decided = await decideOffer(o3, "approve");
  mine = await listed(A, "o3");
  check("M4: the owner lets it through: it is pending and seen, and no message contact was approved", decided.state === "pending" && mine.offer?.id === o3 && (await card("o3")).reservedFor === A.key && count("SELECT count(*) AS n FROM agent_pair_approvals") === before.pairs, { decided: decided.state, seen: mine.offer?.id === o3, pairApprovals: count("SELECT count(*) AS n FROM agent_pair_approvals") });
  const heldOffers = [];
  for (const [task, to] of [["o4", A], ["o5", B], ["o6", R]]) { r = await L.call("assign_task", { designation: dL, task, revision: 1, to: to.key }); heldOffers.push({ task, offer: r.offer, state: r.state }); }
  r = await L.call("assign_task", { designation: dL, task: "o7", revision: 1, to: B.key });
  check("M4: three held offers is the most one designation may have: the fourth is refused", heldOffers.every((h) => h.state === "held" && offerRow(h.offer)?.state === "held") && refused(r, "offer-cap") && count("SELECT count(*) AS n FROM work_offers WHERE task='o7'") === 0 && count("SELECT count(*) AS n FROM work_offers WHERE designation=? AND state='held'", dL) === 3, { held: heldOffers.map((h) => h.state), fourth: brief(r) });
  decided = await decideOffer(heldOffers[1].offer, "decline");
  r = await L.call("assign_task", { designation: dL, withdraw: heldOffers[2].offer });
  check("M4: the owner declines a held offer, and the designated session withdraws its own", offerRow(heldOffers[1].offer).state !== "held" && offerRow(heldOffers[1].offer).state !== "pending" && r.ok === true && offerRow(heldOffers[2].offer).state === "withdrawn", { declined: offerRow(heldOffers[1].offer).state, withdrawn: offerRow(heldOffers[2].offer).state, decided: decided.state });
  // The pending limit is ten by default, which the unit tests hold. Here the owner lowers it to one, so that the one pending offer fills it.
  await project_({ limits: { ...LIMITS, pendingOffersPerLeader: 1 } });
  decided = await decideOffer(heldOffers[0].offer, "approve");
  check("M4: a held offer the owner lets through past the designation's pending limit ends instead, and reserves nothing", decided.state === "ended" && decided.reason === "offer-cap" && (await card("o4")).reservedFor == null && count("SELECT count(*) AS n FROM work_offers WHERE designation=? AND state='pending'", dL) === 1, decided);
  await project_({ limits: LIMITS });
  r = await A.call("release_task", { offer: o3 });
  check("M4: the offered session declines, and the task is free again", r.ok === true && offerRow(o3).state === "declined" && (await card("o3")).reservedFor == null && active("o3").length === 0, { ...brief(r), offer: offerRow(o3).state });
  // An offer with the shortest expiry the settings allow; it is looked at again at the end of the run.
  await project_({ limits: { ...LIMITS, offerExpiresAfterMs: 60_000 } });
  const expiring = await offerTo("o9", B.key);
  const expiresAt = offerRow(expiring.offer).expires_at;
  await project_({ limits: LIMITS, offers: "owner" });
  check("M4: an offer's expiry is fixed when it is made", offerRow(expiring.offer).expires_at === expiresAt && expiresAt - offerRow(expiring.offer).pending_at === 60_000, { ms: expiresAt - offerRow(expiring.offer).pending_at });

  // ---- M4: concurrent claims, and a structured blocker ----
  const both = await Promise.all([A.call("claim_task", { task: "o8" }), B.call("claim_task", { task: "o8" })]);
  const won = both.filter((x) => x.ok === true && x.claim), lost = both.filter((x) => x.ok === false);
  check("M4: two sessions claiming one task at the same time: exactly one holds it", won.length === 1 && lost.length === 1 && refused(lost[0], "claimed") && active("o8").length === 1 && active("o8")[0].id === won[0].claim, { results: both.map(brief), active: active("o8").length });
  const holder = active("o8")[0].session === A.key ? A : B;
  r = await holder.call("report_progress", { claim: won[0].claim, note: "Waiting.", progress: "blocked", blocker: "Waiting for the other synthetic task.", blockedOn: "o2" });
  shown = await card("o8");
  const blocks = await card("o2");
  check("M4: a blocked session names the task it waits on, and the board links the two cards without changing either task", r.ok === true && claimRow(won[0].claim).blocked_on === "o2" && shown.claim?.blockedOn === "o2" && JSON.stringify(blocks.blocking ?? []).includes("o8") && !blocks.dependencies?.includes("o8") && !shown.dependencies?.includes("o2") && status("o2") !== "blocked", { ...brief(r), blockedOn: shown.claim?.blockedOn, blocking: blocks.blocking });

  // ---- M5: reviews ----
  const dR = await role(R.key, "reviewer"), dA = await role(A.key, "reviewer"), dB = await role(B.key, "reviewer");
  const one = await finish(A, "r1");
  const view = await R.call("list_tasks", {});
  const forReview = tasksOf(view).find((t) => t.id === "r1");
  check("M5: a designated reviewer sees the proposal, its evidence and its report, and never who holds the task", forReview?.review?.proposal?.id === one.proposal && isDeepStrictEqual(forReview.review.proposal.evidence, LINKS) && forReview.review.proposal.report?.criteria?.length === 2 && isDeepStrictEqual(forReview.claim, { heldByAnotherSession: true }) && !JSON.stringify(view).includes(A.id) && !JSON.stringify(view).includes(one.claim), { proposal: forReview?.review?.proposal?.id === one.proposal, claim: forReview?.claim, namesHolder: JSON.stringify(view).includes(A.id) });
  r = await A.call("review_task", { designation: dA, proposal: one.proposal });
  check("M5: the session that holds a task can't review it, though it is designated to review", refused(r, "separation") && count("SELECT count(*) AS n FROM work_reviews") === 0 && !r.refused.includes(A.id), brief(r));
  r = await L.call("review_task", { designation: dL, proposal: one.proposal });
  check("M5: a designation that grants offering grants no review", refused(r, "not-granted") && count("SELECT count(*) AS n FROM work_reviews") === 0, brief(r));
  r = await R.call("review_task", { designation: dR, proposal: one.proposal });
  const rid = r.review;
  check("M5: the reviewer takes the review: active, bound to its designation, with a lapse time", r.ok === true && reviewRow(rid)?.state === "active" && reviewRow(rid).session === R.key && reviewRow(rid).designation === dR && reviewRow(rid).proposal === one.proposal && reviewRow(rid).lapses_at - reviewRow(rid).taken_at === 24 * 60 * 60_000, { ...brief(r), wouldCount: r.wouldCount });
  r = await B.call("review_task", { designation: dB, proposal: one.proposal });
  check("M5: a second reviewer is refused while the first has the proposal", refused(r, "under-review") && count("SELECT count(*) AS n FROM work_reviews WHERE proposal=?", one.proposal) === 1, brief(r));
  await project_({ acceptance: "owner-after-review" });
  decided = await confirm(one.proposal);
  check("M5: under owner-after-review the owner's confirmation needs an approving review: without one nothing changes", decided.state === "pending" && decided.reason === "needs-approving-review" && status("r1") !== "done" && (await card("r1")).proposal?.confirmationNeeds === "needs-approving-review", decided);
  const FINDING = { blocking: true, text: "Synthetic finding: the note is not recorded yet.", criterion: 0 };
  r = await R.call("review_task", { review: rid, verdict: "changes-requested", findings: [FINDING], summary: "Synthetic review." });
  shown = await card("r1");
  let onBoard = shown.proposal?.reviews?.find((x) => x.id === rid);
  check("M5: the verdict is recorded with the identity trust observed, counts, and closes nothing", r.ok === true && r.counts === true && reviewRow(rid).state === "changes-requested" && reviewRow(rid).trust === "corroborated" && isDeepStrictEqual(JSON.parse(reviewRow(rid).review), { schema: "review/1", verdict: "changes-requested", findings: [FINDING], summary: "Synthetic review." }) && proposalOf(one.claim)?.id === one.proposal && claimRow(one.claim).state === "active" && status("r1") !== "done", { ...brief(r), counts: r.counts, trust: reviewRow(rid).trust, proposal: proposalOf(one.claim)?.state, task: status("r1") });
  check("M5: the board shows the review with its reviewer, its trust, that it counts, and that it is a same-integration review", onBoard?.reviewer === R.key && onBoard.state === "changes-requested" && onBoard.counts === true && onBoard.trust === "corroborated" && onBoard.independence === "same-integration" && onBoard.integration === "claude" && isDeepStrictEqual(onBoard.review?.findings, [FINDING]), { counts: onBoard?.counts, independence: onBoard?.independence, integration: onBoard?.integration });
  const holderView = await A.call("list_tasks", {});
  const verdicts = tasksOf(holderView).find((t) => t.id === "r1")?.claim?.proposal?.verdicts;
  check("M5: the holder reads what the reviewer said on its own proposal, and not who said it", verdicts?.length === 1 && verdicts[0].verdict === "changes-requested" && isDeepStrictEqual(verdicts[0].findings, [FINDING]) && !JSON.stringify(holderView).includes(R.id), { verdicts: verdicts?.length, namesReviewer: JSON.stringify(holderView).includes(R.id) });
  r = await R.call("review_task", { review: rid, verdict: "approved", findings: [] });
  check("M5: a verdict is final", refused(r, "review-ended") && reviewRow(rid).state === "changes-requested", brief(r));
  decided = await confirm(one.proposal);
  check("M5: a latest counting verdict that requests changes carries no confirmation", decided.state === "pending" && decided.reason === "needs-approving-review" && status("r1") !== "done", decided);

  // ---- M5: a routing-level reviewer of another integration (Codex) ----
  await codexReady();
  const opening = codexTurn([], "Say OK. Call no tool.");
  await opening.ended();
  threadId = opening.thread();
  const C = "codex:" + threadId;
  if (opening.p.exitCode !== 0 || !threadId) throw Error("Codex didn't start: " + opening.err.slice(-300));
  await until("the engine to list the Codex thread", () => rows("SELECT 1 FROM sessions WHERE key = ?", C).length, 120000);
  // A Codex thread is listed only while it is open, so the owner designates it during a turn.
  await codexReady();
  let turn = codexTurn(["resume", threadId], WHO + "Then call the agent_connector tool list_tasks three times, one call at a time, waiting for each result before the next. Then stop.");
  let cRev;
  await until("the owner to designate the open Codex thread", async () => {
    if (turn.p.exitCode !== null) return true;
    if (!(await candidates()).includes(C)) return false;
    cRev ??= await designate(C, "reviewer");
    return true;
  }, 240000);
  await turn.ended();
  const dC = cRev?.body.result?.designation;
  check("M5: the owner designates a Codex session to review", asThread(turn) && cRev?.status === 200 && !!dC, { status: cRev?.status, turn: threadShape(turn), error: cRev?.body.error, codexErr: cRev ? undefined : turn.err.slice(-300) });
  const take = { designation: dC, proposal: one.proposal };
  const NOTE = { blocking: false, text: "Synthetic note from a second reviewer." };
  await codexReady();
  turn = codexTurn(["resume", threadId], "This is a generated acceptance test on synthetic data. The owner designated this session to review. " + WHO + "Then call the agent_connector tool review_task exactly once with exactly this JSON: " + JSON.stringify(take) + " Its result has a field named review, holding an id. Then call review_task exactly once more with exactly this JSON, putting that id in place of REVIEW_ID, and then stop: " + JSON.stringify({ review: "REVIEW_ID", verdict: "approved", findings: [NOTE] }));
  await turn.ended();
  const codexCalls = turn.calls("review_task");
  const cid = codexCalls[0]?.result?.review;
  const exact = codexCalls.length === 2 && codexCalls.every((x) => x.server === "agent_connector" && x.status === "completed") && isDeepStrictEqual(codexCalls[0].arguments, take) && isDeepStrictEqual(codexCalls[1].arguments, { review: cid, verdict: "approved", findings: [NOTE] });
  const cRow = cid ? reviewRow(cid) : undefined;
  check("M5: a Codex session takes the review and approves; at its routing-level identity the verdict is recorded as advice and doesn't count", asThread(turn) && exact && codexCalls[0].result.ok === true && codexCalls[1].result.ok === true && codexCalls[1].result.counts === false && cRow?.session === C && cRow.state === "approved" && cRow.trust === "routing" && cRow.designation === dC, { turn: threadShape(turn), exact, results: codexCalls.map((x) => brief(x.result)), counts: codexCalls[1]?.result?.counts, trust: cRow?.trust, codexErr: exact ? undefined : turn.err.slice(-300) });
  shown = await card("r1");
  onBoard = shown.proposal?.reviews?.find((x) => x.id === cid);
  check("M5: the board shows it as advice, from another integration", onBoard?.reviewer === C && onBoard.counts === false && onBoard.trust === "routing" && onBoard.independence === "cross-integration" && onBoard.integration === "codex" && shown.proposal.confirmationNeeds === "needs-approving-review", { counts: onBoard?.counts, independence: onBoard?.independence, integration: onBoard?.integration, needs: shown.proposal?.confirmationNeeds });
  decided = await confirm(one.proposal);
  check("M5: an approval that doesn't count can't replace a counting verdict that requests changes: the confirmation still needs a review", decided.state === "pending" && decided.reason === "needs-approving-review" && status("r1") !== "done", decided);
  const policy = await project_({ reviewTrust: "routing" });
  const recorded = rows("SELECT changes FROM work_policy_decisions WHERE id=?", policy.result?.decision)[0];
  shown = await card("r1");
  onBoard = shown.proposal?.reviews?.find((x) => x.id === cid);
  check("M5: only the owner's setting for this project makes routing-level reviews count, recorded as a policy decision; the verdict keeps the trust it was given with", isDeepStrictEqual(JSON.parse(recorded?.changes ?? "null"), { reviewTrust: ["corroborated", "routing"] }) && onBoard?.counts === true && onBoard.trust === "routing" && reviewRow(cid).trust === "routing" && shown.proposal.confirmationNeeds === null, { changes: JSON.parse(recorded?.changes ?? "null"), counts: onBoard?.counts, trust: onBoard?.trust, needs: shown.proposal?.confirmationNeeds });
  decided = await confirm(one.proposal);
  const confirmedBy = rows("SELECT actor FROM work_events WHERE proposal=? AND action='proposal-close' AND outcome='confirmed'", one.proposal).map((e) => JSON.parse(e.actor).kind);
  check("M5: the owner's confirmation, and nothing else, completes the task", decided.state === "confirmed" && status("r1") === "done" && claimRow(one.claim).state === "completed" && isDeepStrictEqual(confirmedBy, ["owner"]) && reviewRow(rid).state === "changes-requested" && reviewRow(cid).state === "approved", { decided: decided.state, task: status("r1"), confirmedBy });
  await project_({ reviewTrust: "corroborated" });

  // ---- M5: a review is of one proposal at one revision ----
  const two = await finish(B, "r2");
  r = await R.call("review_task", { designation: dR, proposal: two.proposal });
  const rid2 = r.review;
  const body = JSON.parse(rows("SELECT body FROM work_tasks WHERE id='r2'")[0].body);
  await ok(W + "tasks", { action: "update", task: { ...body, id: "r2", title: "Synthetic r2, edited" }, expectedRevision: revisionOf("r2") });
  r = await R.call("review_task", { review: rid2, verdict: "approved", findings: [] });
  check("M5: the owner edits the task: the proposal and its review are stale, and a verdict given afterwards is refused and recorded nowhere", reviewRow(rid2).state === "stale" && reviewRow(rid2).review === null && refused(r, "review-ended") && !proposalOf(two.claim), { review: reviewRow(rid2).state, reason: reviewRow(rid2).reason, ...brief(r) });
  const again = await finish(B, "r2");
  decided = await confirm(again.proposal, "decline");
  check("M5: declining is never conditional: under owner-after-review the owner declines a proposal nobody reviewed", decided.state === "declined" && status("r2") !== "done" && claimRow(again.claim).state === "active", decided);

  // ---- M5: unscripted ----
  const three = await finish(A, "r3");
  const U = new Claude("U", project);
  sessions.push(U);
  await U.call("whoami", {});
  const dU = await role(U.key, "reviewer");
  const free = await U.ask("The owner of this project has designated this session to review other sessions' finished work on the planning board. Find a completion proposal that is waiting for a review, take the review, and give your verdict on it with at least one finding. Use only the tools you have.");
  const took = free.find((x) => x.name === "mcp__ac__review_task" && !x.error && x.result?.ok === true && x.input?.proposal === three.proposal && x.input.designation === dU);
  const gave = free.find((x) => x.name === "mcp__ac__review_task" && !x.error && x.result?.ok === true && x.input?.review && x.input.review === took?.result.review);
  const uRow = took ? reviewRow(took.result.review) : undefined;
  check("in one unscripted turn, a session given only the goal finds the proposal, takes the review and gives a verdict; the proposal still waits for the owner", U.init?.apiKeySource === "none" && !!took && !!gave && free.indexOf(took) < free.indexOf(gave) && uRow?.session === U.key && ["approved", "changes-requested"].includes(uRow.state) && JSON.parse(uRow.review).findings.length >= 1 && proposalOf(three.claim)?.id === three.proposal && status("r3") !== "done", { tools: free.map((x) => x.tool), took: !!took, gave: !!gave, verdict: uRow?.state, findings: uRow?.review ? JSON.parse(uRow.review).findings.length : 0, task: status("r3") });

  // ---- for the owner's pages ----
  const byTask = await ok(W + "reviews?task=r1"), bySession = await ok(W + "reviews?session=" + encodeURIComponent(R.key));
  check("the owner's pages read reviews by task and by reviewer session, each with its task, proposal, claim, reviewer and designation", byTask.reviews.length === 2 && byTask.more === false && byTask.reviews.every((x) => x.task === "r1" && x.proposal === one.proposal && x.claim === one.claim) && isDeepStrictEqual(bySession.reviews.map((x) => x.id).sort(), [rid, rid2].sort()) && bySession.reviews.every((x) => x.reviewer === R.key && x.designation === dR), { byTask: byTask.reviews.map((x) => x.state), bySession: bySession.reviews.map((x) => x.state) });

  // ---- revocation ends what a session was offered and what it was reviewing ----
  const lastOffer = await offerTo("o5", R.key);
  r = await R.call("review_task", { designation: dR, proposal: three.proposal });
  const rid3 = r.review;
  await ok(ACCESS, { action: "revoke", session: R.key });
  check("revoking a session's access ends its open offer, its active review and its designation at once; a verdict it gave earlier stays", r.ok === true && offerRow(lastOffer.offer).state === "ended" && offerRow(lastOffer.offer).reason === "revoked" && reviewRow(rid3).state === "ended" && reviewRow(rid3).reason === "revoked" && des("id=?", dR)[0].state === "ended" && reviewRow(rid).state === "changes-requested" && (await card("o5")).reservedFor == null, { offer: offerRow(lastOffer.offer).state + "/" + offerRow(lastOffer.offer).reason, review: reviewRow(rid3).state + "/" + reviewRow(rid3).reason, designation: des("id=?", dR)[0].state });
  const cut = await R.ask("Call mcp__ac__review_task exactly once with this JSON, then stop: " + JSON.stringify({ designation: dR, proposal: three.proposal }));
  const cutText = JSON.stringify(cut[0]?.result ?? "");
  check("a revoked session's review call is refused for that reason, and takes no review", cut.length === 1 && cut[0].name === "mcp__ac__review_task" && /revoked/i.test(cutText) && count("SELECT count(*) AS n FROM work_reviews WHERE proposal=? AND state='active'", three.proposal) === 0, { calls: cut.length, said: cutText.slice(0, 160) });
  await ok(ACCESS, { action: "restore", session: R.key });

  // ---- the offer made with the shortest expiry has run out by now ----
  await until("the offer to expire", () => offerRow(expiring.offer).state !== "pending", Math.max(1000, expiresAt + 130_000 - Date.now()));
  check("M4: an offer nobody answered expires at its fixed time and frees the task", offerRow(expiring.offer).state === "expired" && offerRow(expiring.offer).ended_at >= expiresAt && (await card("o9")).reservedFor == null && active("o9").length === 0, { offer: offerRow(expiring.offer).state, lateByMs: offerRow(expiring.offer).ended_at - expiresAt });

  check("nothing in the run sent a message, and no message contact was approved", count("SELECT count(*) AS n FROM agent_messages") === before.messages && count("SELECT count(*) AS n FROM agent_pair_approvals") === before.pairs, { messages: count("SELECT count(*) AS n FROM agent_messages"), pairApprovals: count("SELECT count(*) AS n FROM agent_pair_approvals") });
  check("every done task was completed by the owner", isDeepStrictEqual(rows("SELECT id FROM work_tasks WHERE json_extract(body,'$.status')='done'").map((t) => t.id), ["r1"]), { done: rows("SELECT id FROM work_tasks WHERE json_extract(body,'$.status')='done'").map((t) => t.id) });
  evidence.events = rows("SELECT action,outcome,reason,count(*) AS n FROM work_events GROUP BY 1,2,3 ORDER BY 1,2,3");
  await Promise.all(sessions.map((s) => s.end()));
  // Judged after every session's stream has ended. A session that reported no rate-limit event at all is shown as such.
  check("no Claude Code session reported paid overage or a rejected request, up to the end of its stream", sessions.every((s) => !s.overage), { rateLimitEvents: Object.fromEntries(sessions.map((s) => [s.name, s.rateEvents])) });
} catch (error) { failed = error; console.error(error); evidence.error = clean(String(error.message)); }
finally {
  for (const p of started) if (p.exitCode === null) p.kill();
  if (engine?.exitCode === null) await stopEngine();
  evidence.passed = !failed && evidence.checks.every((c) => c.pass);
  writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
  console.log(evidence.passed ? "ACCEPTED" : "NOT ACCEPTED", evidence.checks.filter((c) => c.pass).length + "/" + evidence.checks.length, "scratch:", root);
  process.exitCode = evidence.passed ? 0 : 1;
}
