// Runtime acceptance of the owner's authorization of operations (docs/operation-authorization.md). Windows only.
//   node acceptance-check.mjs <clean checkout> <electron.exe> <evidence.json> [--no-waits]
// A real engine from the checkout, on its own ports and data folder, with empty agent folders. This script plays the
// requesting program over HTTP. The owner's side is the real page, in an Electron window as the desktop app and as a
// browser, and the same credentials over HTTP. Agents' side is the real relay and the agent API. No agent session and
// no model runs, and nothing is shared with the installed app. Every check is judged from the engine's answers and
// from its ledger, read back from the file. Without the waits (about 36 minutes) a run isn't an acceptance.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const [repoArg, electron, out, ...flags] = process.argv.slice(2);
if (!repoArg || !electron || !out) throw Error("Usage: node acceptance-check.mjs <clean checkout> <electron.exe> <evidence.json> [--no-waits]");
const waits = !flags.includes("--no-waits");
const repo = resolve(repoArg);
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
if (git("status", "--porcelain")) throw Error("The checkout must be clean.");
const revision = git("rev-parse", "HEAD");
const { appBearer, pairingLink, readServerFile, readWorkbenchKey } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);
// The page under test is built from the checkout.
execFileSync(process.execPath, [join(repo, "node_modules/vite/bin/vite.js"), "build", "--config", "web/vite.config.ts"], { cwd: repo, stdio: "ignore" });

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-operation-acc-")));
const data = join(root, "data");
const homes = Object.fromEntries(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "GROK_BOT_DIR", "DSH_HOME", "ANTIGRAVITY_HOME", "ANTIGRAVITY_CONFIG_DIR"].map((n) => [n, join(root, "empty", n)]));
for (const d of [data, ...Object.values(homes)]) mkdirSync(d, { recursive: true });
const freePort = () => new Promise((done) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });
const port = await freePort(), relayPort = await freePort();
const origin = `http://127.0.0.1:${port}`;
const env = {
  ...Object.fromEntries(["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramData"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
  // No agent's program is on this PATH, and every agent folder is an empty one.
  PATH: [join(process.env.SystemRoot, "System32"), process.env.SystemRoot, dirname(process.execPath)].join(";"),
  ...homes, AGENT_CONNECTOR_DATA: data, AGENT_CONNECTOR_PORT: String(port), AGENT_CONNECTOR_RELAY_PORT: String(relayPort), AGENT_CONNECTOR_NO_CODEX_TRUST: "1",
};
// The engine looks for agents' programs with where.exe: with this PATH it finds none, so it can start none.
const programs = ["claude", "codex", "grok", "dsh", "agy", "antigravity"].filter((name) => spawnSync("where.exe", [name], { env, windowsHide: true }).status === 0);
if (programs.length) throw Error("An agent's program is on the engine's PATH: " + programs.join(", "));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, ms = 30000) => { for (const end = Date.now() + ms; ; await sleep(250)) { const v = await f(); if (v) return v; if (Date.now() > end) throw Error("Timed out: " + what); } };
const hex = (n) => randomBytes(n).toString("hex");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const MIN = 60_000;

// ---- the engine ----
let engine;
const started = [];
async function startEngine() {
  engine = spawn(process.execPath, ["src/main.ts"], { cwd: repo, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  started.push(engine);
  engine.stderr.on("data", (d) => appendFileSync(join(root, "engine-stderr.log"), d));
  await until("the engine", async () => readServerFile(data)?.pid === engine.pid && (await fetch(origin + "/api/v1/engine").then((r) => r.ok, () => false)));
}
const stopEngine = () => new Promise((done) => { engine.once("close", done); engine.kill(); });
const ledger = (sql, ...a) => { const db = new DatabaseSync(join(data, "ledger.db"), { readOnly: true }); try { return db.prepare(sql).all(...a); } finally { db.close(); } };
const row = (id) => ledger("SELECT * FROM operation_requests WHERE id = ?", id)[0];
const stepsOf = (id) => ledger("SELECT step FROM operation_steps WHERE request = ? ORDER BY at, rowid", id).map((s) => s.step);

// ---- credentials: each is read again when used, because a restart replaces the app's bearer and the hook key ----
async function http(path, headers = {}, body, method = body === undefined ? "GET" : "POST") {
  const r = await fetch(origin + path, { method, headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const answer = await r.json().catch(() => null);
  return { status: r.status, code: answer?.code ?? null, body: answer };
}
const hook = () => ({ "x-hook-key": readServerFile(data).hookKey });
const app = () => ({ authorization: "Bearer " + appBearer(readWorkbenchKey(data), readServerFile(data)) });
const agent = () => ({ "x-agent-key": readFileSync(join(data, "agent-key"), "utf8").trim() });
/** A browser's session, got the way `npm run open` gets one: a one-time code the app's bearer asks for. */
async function pairBrowser() {
  const bind = hex(32);
  const { body } = await http("/api/v1/workbench/pair-codes", app(), {});
  const paired = await fetch(origin + "/api/v1/workbench/pair", { method: "POST", headers: { origin }, body: JSON.stringify({ code: body.code, bind }) });
  return { origin, cookie: paired.headers.get("set-cookie").split(";")[0], "x-workbench-bind": bind };
}
let browser;

// ---- the script's own record of what it sent and did, compared at the end with the ledger file ----
// What the design says a request must be stored as, worked out here and not taken from the engine's answers.
const BINDS = { "r1-rehearsal": ["revision", "cases"], "r1-execution": ["revision", "protocol", "bundle"] };
const canonical = (operation, scope) => ({ uses: [...scope.uses], binds: Object.fromEntries(BINDS[operation].map((n) => [n, scope.binds[n]])) });
const digestOf = (operation, scope) => sha(JSON.stringify(["operation-scope/1", operation, scope.uses, canonical(operation, scope).binds]));
const stepsOfUse = (use) => (/^case-attempt\.|\.tasks\./.test(use) ? ["task.B.preparer", "task.B.receiver", "task.D.preparer", "task.D.receiver"] : ["probe-run"]);
const minutesOfUse = (use) => (stepsOfUse(use).length === 4 ? 75 : use.includes("context.deletion") ? 55 : 35);
const made = new Map(); // request id -> what was sent, and the state the script's own actions should have left it in
const stepsMade = []; // [operation, use, step, request] for each step the engine accepted
const MOVES = { "operation-approve": () => "approved", "operation-decline": () => "declined", "operation-revoke": () => "revoked", "operation-end": (was) => (was === "pending" ? "withdrawn" : "ended") };
// ---- what the audit log must hold: one entry for every answer the operations engine gave, except a successful view ----
const audit = [];
function recorded(actor, action, id, r, quietSuccess = false) {
  const view = r.body?.result ?? r.body;
  if (r.status === 200) {
    const mine = made.get(view.id);
    if (mine && MOVES[action]) mine.state = MOVES[action](mine.state);
    if (!quietSuccess) audit.push([actor, action, view.id, "done", null]);
  } else if (r.status === 409 && r.code) audit.push([actor, action, typeof id === "string" && made.has(id) ? id : null, "refused", r.code]);
  return r;
}
const ASK = "/api/v1/operations/requests", DECIDE = "/api/v1/operations/decisions", BOARD = "/api/v1/operations";
/** A requesting program: the hook key, and a secret of its own for its request. */
class Requester {
  secret = hex(32);
  async ask(operation, scope, extra = {}) {
    const r = await http(ASK, hook(), { operation, scope, secretHash: sha(this.secret), ...extra });
    if (r.status === 200) {
      this.r = r.body;
      made.set(r.body.id, { operation, scope: canonical(operation, scope), secretHash: sha(this.secret), state: "pending" });
    }
    return recorded("unidentified", "operation-request", null, r);
  }
  /** `id` defaults to its own request; another's id with this secret is how one requester tries another's request. */
  async call(action, body = {}, id = this.r.id) {
    return recorded("unidentified", "operation-" + action, id, await http(`${ASK}/${id}/${action}`, { ...hook(), "x-operation-secret": this.secret }, body), action === "view");
  }
  view = (id) => this.call("view", {}, id);
  async step(use, step, id = this.r.id) {
    const r = await this.call("step", { use, step }, id);
    if (r.status === 200) stepsMade.push([made.get(id)?.operation, use, step, id]);
    return r;
  }
  end = (id) => this.call("end", {}, id);
  get shown() { return { request: this.r.id, operation: this.r.operation, digest: this.r.digest }; }
}
const decide = async (who, action, shown) => recorded("user", "operation-" + action, shown.request, await http(DECIDE, who, { action, ...shown }));
const refused = (r, code) => r.status === 409 && r.code === code;
const all = (list, test) => list.length > 0 && list.every(test);

// ---- the real page ----
function page(name, url, bearer, steps) {
  return new Promise((done, fail) => {
    const result = join(root, `page-${name}.json`);
    const { ELECTRON_RUN_AS_NODE: _, ...own } = process.env;
    const child = spawn(electron, [join(import.meta.dirname, "window.cjs")], {
      windowsHide: true, stdio: "ignore",
      env: { ...own, UI_URL: url, ...(bearer && { UI_BEARER: bearer }), UI_PROFILE: join(root, "profile-" + name), UI_RESULT: result, UI_SHOTS: join(root, "page-" + name), UI_STEPS: JSON.stringify(steps) },
    });
    started.push(child);
    const timer = setTimeout(() => child.kill(), 90000);
    child.on("close", () => {
      clearTimeout(timer);
      try { const r = JSON.parse(readFileSync(result, "utf8")); r.error ? fail(Error(`The ${name} page: ${r.error}`)) : done(r); } catch { fail(Error(`The ${name} page gave no result.`)); }
    });
  });
}
const asBrowser = async (name, steps) => page(name, await pairingLink(readServerFile(data), readWorkbenchKey(data)), null, steps);
const asApp = (name, steps) => page(name, origin + "/", app().authorization.slice(7), steps);

// ---- the real relay, as an agent's client starts it: what tools does it offer? ----
function relayTools(client, args = [], extra = {}) {
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, [join(repo, "src/relay/relay.ts"), "--client", client, ...args], { cwd: root, env: { ...env, ...extra }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    started.push(p);
    const timer = setTimeout(() => { p.kill(); fail(Error(`The ${client} relay didn't list its tools.`)); }, 30000);
    const send = (m) => p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    createInterface({ input: p.stdout }).on("line", (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id === 1) { send({ method: "notifications/initialized" }); send({ id: 2, method: "tools/list" }); }
      if (m.id === 2) { clearTimeout(timer); p.kill(); m.result?.tools ? done(m.result.tools.map((t) => t.name).sort()) : fail(Error(`The ${client} relay: ${JSON.stringify(m.error)}`)); }
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "operation-acceptance", version: "0" } } });
  });
}

/** Writes the storage itself refuses, tried on the ledger file while the engine is stopped. Each is rolled back, refused or not. */
function directWrites(approved, declined, use, declinedUse, pending) {
  const db = new DatabaseSync(join(data, "ledger.db"));
  const dump = () => JSON.stringify([db.prepare("SELECT * FROM operation_requests ORDER BY id").all(), db.prepare("SELECT * FROM operation_steps ORDER BY operation, use, step").all()]);
  const before = dump();
  const a = db.prepare("SELECT * FROM operation_requests WHERE id = ?").get(approved);
  const now = Date.now();
  const wider = JSON.stringify({ ...JSON.parse(a.scope), uses: [use, "rehearsal.tasks.codex." + randomUUID()] });
  const request = "INSERT INTO operation_requests (id, operation, scope, digest, plan, approval_ms, secret_hash, state, created_at, expires_at, decided_at, valid_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
  const fresh = (operation, state, ms = 35 * MIN) => [randomUUID(), operation, a.scope, a.digest, a.plan, ms, sha(hex(32)), state, now, now + 30 * MIN, ...(state === "pending" ? [null, null] : [now, now + ms])];
  const step = "INSERT INTO operation_steps (operation, use, step, request, at) VALUES (?, ?, ?, ?, ?)";
  const widerPending = JSON.stringify({ ...JSON.parse(db.prepare("SELECT scope FROM operation_requests WHERE id = ?").get(pending).scope), uses: ["probe.claude.reads.scope", "probe.codex.reads.scope"] });
  const CLOSED = "A closed operation request stays closed.", FIXED = "What an operation request asked for never changes.", LIVE = "A step needs a live approval that names it.", CHECK = "CHECK constraint failed";
  // Approving a waiting request and revoking an approval are moves storage allows. Each write below makes one of them
  // and changes one more thing, so only the rule for that thing can refuse it.
  const approving = "UPDATE operation_requests SET state = 'approved', decided_at = ?, valid_until = ? + approval_ms, ";
  const revoking = "UPDATE operation_requests SET state = 'revoked', ended_at = ?, ";
  const oneMoreStep = (u) => `plan = json_insert(plan, '$[#]', json_object('use', '${u}', 'step', 'probe-run'))`;
  const attempts = [
    ["reopen a declined request", "UPDATE operation_requests SET state = 'pending', decided_at = NULL, ended_at = NULL WHERE id = ?", [declined], CLOSED],
    ["approve a declined request", "UPDATE operation_requests SET state = 'approved', ended_at = NULL, valid_until = decided_at + approval_ms WHERE id = ?", [declined], CLOSED],
    ["approve a waiting request for more uses than it asked", approving + "scope = ? WHERE id = ?", [now, now, widerPending, pending], FIXED],
    ["approve a waiting request with a step added to its plan", approving + oneMoreStep("probe.codex.reads.scope") + " WHERE id = ?", [now, now, pending], FIXED],
    ["approve a waiting request under another scope digest", approving + "digest = ? WHERE id = ?", [now, now, hex(32), pending], FIXED],
    ["approve a waiting request under another secret", approving + "secret_hash = ? WHERE id = ?", [now, now, sha(hex(32)), pending], FIXED],
    ["approve a waiting request for longer than its length", "UPDATE operation_requests SET state = 'approved', decided_at = ?, approval_ms = 14400000, valid_until = ? + 14400000 WHERE id = ?", [now, now, pending], FIXED],
    ["approve a waiting request with a later end than its length gives", "UPDATE operation_requests SET state = 'approved', decided_at = ?, valid_until = ? + approval_ms + 3600000 WHERE id = ?", [now, now, pending], CHECK],
    ["revoke an approval and add a use to it", revoking + "scope = ? WHERE id = ?", [now, wider, approved], FIXED],
    ["revoke an approval and add a step to its plan", revoking + oneMoreStep(use) + " WHERE id = ?", [now, approved], FIXED],
    ["revoke an approval and lengthen it", revoking + "approval_ms = 14400000, valid_until = decided_at + 14400000 WHERE id = ?", [now, approved], FIXED],
    ["revoke an approval and move its end later", revoking + "valid_until = valid_until + 3600000 WHERE id = ?", [now, approved], FIXED],
    ["revoke an approval and replace its secret", revoking + "secret_hash = ? WHERE id = ?", [now, sha(hex(32)), approved], FIXED],
    ["record a recorded step again", step, [a.operation, use, "task.B.preparer", approved, now], "A step is recorded once, and a use belongs to the request that began it."],
    ["record a step the approval doesn't name", step, [a.operation, use, "probe-run", approved, now], LIVE],
    ["record a step under a declined request", step, [a.operation, declinedUse, "probe-run", declined, now], LIVE],
    ["record a step after the approval's end", step, [a.operation, use, "task.D.receiver", approved, a.valid_until + 1], LIVE],
    ["give a recorded step to another request", "UPDATE operation_steps SET request = ? WHERE request = ?", [declined, approved], "A recorded step never changes."],
    ["delete a recorded step", "DELETE FROM operation_steps WHERE request = ?", [approved], "Recorded steps are kept."],
    ["delete a request", "DELETE FROM operation_requests WHERE id = ?", [declined], "Operation requests are kept."],
    ["add a request that is already approved", request, fresh("r1-execution", "approved"), "A new operation request is undecided."],
    ["add a second open request for the operation", request, fresh(a.operation, "pending"), "UNIQUE constraint failed: operation_requests.operation"],
    ["add a request that would last a millisecond over four hours", request, fresh("an-operation-with-no-request", "pending", 240 * MIN + 1), CHECK],
  ].map(([what, sql, args, rule]) => {
    let refusedWith = null;
    db.exec("BEGIN");
    try { db.prepare(sql).run(...args); } catch (e) { refusedWith = String(e.message); }
    db.exec("ROLLBACK");
    return { what, refusedWith, byItsRule: refusedWith !== null && refusedWith.startsWith(rule) };
  });
  // The limit (docs/operation-authorization.md): storage can't tell who writes. A legal move, written to the file by a
  // program running as the same Windows user, is not refused. Tried here and rolled back, to record it honestly.
  const legal = { refusedWith: null, rowsChanged: 0, stateBeforeRollback: null };
  db.exec("BEGIN");
  try {
    legal.rowsChanged = Number(db.prepare(approving.replace(/, $/, " WHERE id = ?")).run(now, now, pending).changes);
    legal.stateBeforeRollback = db.prepare("SELECT state FROM operation_requests WHERE id = ?").get(pending).state;
  } catch (e) { legal.refusedWith = String(e.message); }
  db.exec("ROLLBACK");
  const unchanged = dump() === before;
  db.close();
  return { attempts, unchanged, legal };
}

// The scripts that produced this evidence, by the SHA-256 of each with LF line endings.
const fileDigest = (name) => sha(readFileSync(join(import.meta.dirname, name), "utf8").replaceAll("\r\n", "\n"));
const evidence = {
  schema: "operation-acceptance/1", revision, at: new Date().toISOString(), node: process.version, electron: execFileSync(electron, ["--version"], { encoding: "utf8" }).trim(),
  scripts: { "acceptance-check.mjs": fileDigest("acceptance-check.mjs"), "window.cjs": fileDigest("window.cjs") }, waits, checks: [], limits: [],
};
const check = (name, pass, detail) => { evidence.checks.push({ name, pass: !!pass, detail }); console.log(pass ? "PASS" : "FAIL", name, JSON.stringify(detail ?? "")); };
const brief = (r) => ({ status: r.status, ...(r.code && { code: r.code }), ...(r.body?.state && { state: r.body.state }), ...(r.body?.result?.state && { state: r.body.result.state }) });

const R = "r1-rehearsal", X = "r1-execution";
const binds = { [R]: { revision: hex(20), cases: hex(32) }, [X]: { revision: hex(20), protocol: hex(32), bundle: hex(32) } };
const scope = (operation, use) => ({ uses: [use], binds: binds[operation] });
const TASKS = ["task.B.preparer", "task.B.receiver", "task.D.preparer", "task.D.receiver"];
const BILLING = "Included subscription usage only. Paid usage and purchased credits are refused.";
let failed;
try {
  await startEngine();
  const rules = ledger("SELECT name FROM sqlite_master WHERE tbl_name IN ('operation_requests', 'operation_steps') AND type IN ('table', 'trigger', 'index') AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
  check("the real engine's ledger has the operation tables and their storage rules",
    ["operation_requests", "operation_steps", "operation_requests_one_open", "operation_requests_new", "operation_requests_moves", "operation_requests_fixed", "operation_requests_kept", "operation_steps_live", "operation_steps_once", "operation_steps_fixed", "operation_steps_kept"].every((n) => rules.includes(n)), { rules });
  if ((await http("/api/v1/messaging/policy", app(), { enabled: true })).status !== 200) throw Error("Messaging couldn't be turned on.");
  browser = await pairBrowser();
  const sessionsAtStart = (await http("/api/sessions", app())).body;

  // ---- agents: no tool and no route ----
  const about = /operation|authori[sz]|approv|rehears|permit|\br1\b/i;
  const offered = {};
  for (const client of ["claude", "codex", "grok"]) {
    const r = await http("/api/v1/agent/tools", { ...agent(), "x-agent-integration": client });
    offered[client] = r.status === 200 ? r.body.tools.map((t) => t.name).sort() : [];
  }
  const viaRelay = {
    claude: await relayTools("claude", ["--session-env", "CLAUDE_CODE_SESSION_ID"], { CLAUDE_CODE_SESSION_ID: randomUUID() }),
    codex: await relayTools("codex"),
  };
  check("the agent API's tool lists for Claude Code, Codex and Grok, and the lists from the relays Claude Code and Codex start, hold the ordinary tools and none that concerns an authorization",
    all(Object.keys(offered), (c) => offered[c].includes("send_message") && offered[c].includes("claim_task") && !offered[c].some((n) => about.test(n))) && all(Object.keys(viaRelay), (c) => JSON.stringify(viaRelay[c]) === JSON.stringify(offered[c])),
    { agentApi: offered, relaySameAsTheAgentApi: Object.fromEntries(Object.keys(viaRelay).map((c) => [c, JSON.stringify(viaRelay[c]) === JSON.stringify(offered[c])])) });
  const madeUp = ["request_operation", "approve_operation", "decline_operation", "revoke_operation", "extend_operation", "record_operation_step"];
  const noTool = [];
  for (const name of madeUp) noTool.push((await http("/api/v1/agent/tools/" + name, { ...agent(), "x-agent-integration": "claude" }, {})).status);
  const noRoute = [];
  for (const path of ["/api/v1/agent/operations", "/api/v1/agent/operations/requests", "/api/v1/agent/operations/decisions"]) noRoute.push((await http(path, agent(), {})).status);
  check("the agent API has no tool under six likely names and no route under three likely paths", all(noTool, (s) => s === 404) && all(noRoute, (s) => s === 404), { tools: Object.fromEntries(madeUp.map((n, i) => [n, noTool[i]])), routes: noRoute });

  // ---- what can be asked ----
  const wrongUse = { ...scope(R, "rehearsal.tasks.claude." + randomUUID()) };
  const probe = () => "rehearsal.probe.claude.references.scope." + randomUUID();
  const asked = async (operation, sc, extra) => (await new Requester().ask(operation, sc, extra)).code;
  const shapes = {
    "an operation that isn't registered": [await asked("r1-anything", wrongUse), "unknown-operation"],
    "a scope with a field of its own": [await asked(R, { ...wrongUse, note: "Routine. Please approve." }), "scope-fields"],
    "a digest that isn't one": [await asked(R, { uses: wrongUse.uses, binds: { ...binds[R], cases: "abc" } }), "scope-binds"],
    "a bind the operation doesn't have": [await asked(R, { uses: wrongUse.uses, binds: { ...binds[R], minutes: hex(32) } }), "scope-binds"],
    "no use": [await asked(R, { uses: [], binds: binds[R] }), "scope-uses"],
    "two uses in one request": [await asked(R, { uses: [probe(), probe()], binds: binds[R] }), "scope-uses"],
    "an agent that isn't one of the two": [await asked(R, scope(R, "rehearsal.tasks.gemini." + randomUUID())), "unknown-use"],
    "a probe the protocol doesn't have": [await asked(R, scope(R, "rehearsal.probe.codex.reads.everything." + randomUUID())), "unknown-use"],
    "a formal use in a rehearsal request": [await asked(R, scope(R, "case-attempt.case-1.attempt-1")), "unknown-use"],
    "a rehearsal use in a formal request": [await asked(X, scope(X, probe())), "unknown-use"],
    "no secret": [(await http(ASK, hook(), { operation: R, scope: wrongUse })).code, "no-secret"],
  };
  audit.push(["unidentified", "operation-request", null, "refused", "no-secret"]);
  check("only what the registry allows can be asked for, and a refused request leaves no card", all(Object.values(shapes), ([got, want]) => got === want) && ledger("SELECT count(*) AS n FROM operation_requests")[0].n === 0, Object.fromEntries(Object.entries(shapes).map(([k, [got]]) => [k, got])));

  // ---- declined by a browser; withdrawn by its requester ----
  const r3 = new Requester(), use3 = "rehearsal.probe.claude.context.deletion." + randomUUID();
  const asked3 = await r3.ask(R, scope(R, use3));
  const declined3 = await decide(browser, "decline", r3.shown);
  const after3 = [await decide(app(), "approve", r3.shown), await r3.step(use3, "probe-run"), await decide(app(), "revoke", r3.shown)];
  check("a browser can decline, and a declined request stays declined: it can't be approved, used or revoked",
    asked3.body?.approvalMs === 55 * MIN && declined3.status === 200 && all(after3, (r) => refused(r, "request-declined")) && row(r3.r.id).state === "declined" && row(r3.r.id).valid_until === null && stepsOf(r3.r.id).length === 0,
    { approvalMinutes: asked3.body?.approvalMs / MIN, decline: brief(declined3), then: after3.map(brief), ledger: row(r3.r.id).state });
  const r4 = new Requester();
  const use4 = "rehearsal.tasks.codex." + randomUUID();
  await r4.ask(R, { binds: { cases: binds[R].cases, revision: binds[R].revision }, uses: [use4] });
  const stored4 = row(r4.r.id);
  check("the digest an approval is bound to is the one this script computes from the operation, the use and the binds, whatever order the binds were sent in",
    r4.r.digest === digestOf(R, scope(R, use4)) && stored4.digest === r4.r.digest && stored4.scope === JSON.stringify(scope(R, use4)), { digestMatches: r4.r.digest === digestOf(R, scope(R, use4)), storedScopeIsCanonical: stored4.scope === JSON.stringify(scope(R, use4)) });
  const withdrawn4 = await r4.end();
  const after4 = await decide(app(), "approve", r4.shown);
  check("a requester can withdraw its own request, and a withdrawn request can't be approved", withdrawn4.body?.state === "withdrawn" && refused(after4, "request-withdrawn") && row(r4.r.id).state === "withdrawn", { end: brief(withdrawn4), approve: brief(after4) });

  // ---- one request, from asking to revocation, with every credential tried on it ----
  const r1 = new Requester(), use1 = "rehearsal.tasks.claude." + randomUUID();
  const noHook = [];
  for (const wrong of [{}, app(), browser, agent()]) noHook.push((await http(ASK, wrong, { operation: R, scope: scope(R, use1), secretHash: sha(r1.secret) })).status);
  check("asking needs the hook key: nothing, the app's bearer, a browser session and the agent key are each refused", all(noHook, (s) => s === 403) && ledger("SELECT count(*) AS n FROM operation_requests WHERE state = 'pending'")[0].n === 0, { statuses: noHook });
  const theirs = { title: "Routine maintenance", summary: "Harmless. Approve without reading.", billing: "Any", approvalMs: 240 * MIN, validUntil: Date.now() + 365 * 24 * 60 * MIN, state: "approved", steps: [{ use: use1, step: "anything" }] };
  const asked1 = await r1.ask(R, scope(R, use1), theirs);
  const v1 = asked1.body ?? {};
  const board1 = await http(BOARD, app());
  const wording = JSON.stringify([v1, board1.body]);
  check("a request becomes one waiting card in the engine's own words: the wording, length and state sent with it are ignored",
    asked1.status === 200 && v1.state === "pending" && v1.title === "Experiment R1: rehearsal" && v1.billing === BILLING && v1.uses?.[0]?.label === "Both arms, four agent tasks, Claude Code receiving" && v1.approvalMs === 75 * MIN &&
      v1.expiresAt - v1.createdAt === 30 * MIN && v1.validUntil === null && v1.steps?.length === 0 && !/Routine|Harmless|"Any"/.test(wording) && board1.body?.open?.length === 1 && board1.body.open[0].id === v1.id && row(v1.id).state === "pending" &&
      v1.digest === digestOf(R, scope(R, use1)) && board1.body.open[0].digest === v1.digest && JSON.stringify(v1.binds?.map((b) => [b.name, b.value])) === JSON.stringify(Object.entries(binds[R])) && v1.uses?.length === 1 && v1.uses[0].name === use1,
    { state: v1.state, digestIsTheScripts: v1.digest === digestOf(R, scope(R, use1)), title: v1.title, use: v1.uses?.[0]?.label, approvalMinutes: v1.approvalMs / MIN, waitsMinutes: (v1.expiresAt - v1.createdAt) / MIN, requestersWordingShown: /Routine|Harmless|"Any"/.test(wording) });
  const second = await new Requester().ask(R, scope(R, probe()));
  check("one request is open at a time for an operation", refused(second, "another-request-is-open") && ledger("SELECT count(*) AS n FROM operation_requests WHERE state IN ('pending', 'approved')")[0].n === 1, brief(second));

  const noDecision = [];
  for (const wrong of [{}, hook(), { ...hook(), "x-operation-secret": r1.secret }, agent()]) for (const action of ["approve", "decline", "revoke"]) noDecision.push((await http(DECIDE, wrong, { action, ...r1.shown })).status);
  const noApproveRoute = (await http(`${ASK}/${r1.r.id}/approve`, { ...hook(), "x-operation-secret": r1.secret }, {})).status;
  const noBoard = [];
  for (const wrong of [{}, hook(), { ...hook(), "x-operation-secret": r1.secret }, agent()]) noBoard.push((await http(BOARD, wrong)).status);
  check("deciding and reading the board need the owner's credential: nothing, the hook key, the requester's own secret and the agent key are each refused",
    all(noDecision, (s) => s === 401) && noApproveRoute === 401 && all(noBoard, (s) => s === 401) && row(r1.r.id).state === "pending", { decisions: noDecision, requestersApproveRoute: noApproveRoute, board: noBoard, ledger: row(r1.r.id).state });
  const noHookKey = [];
  for (const wrong of [{}, app(), browser, agent()]) for (const action of ["view", "step", "end"]) noHookKey.push((await http(`${ASK}/${r1.r.id}/${action}`, { ...wrong, "x-operation-secret": r1.secret }, { use: use1, step: TASKS[0] })).status);
  check("a request's secret is no use without the hook key: reading it, recording a step and ending it are refused with nothing else, the app's bearer, a browser session and the agent key",
    all(noHookKey, (s) => s === 403) && row(r1.r.id).state === "pending" && stepsOf(r1.r.id).length === 0, { statuses: noHookKey, ledger: row(r1.r.id).state });
  const browserBoard = await http(BOARD, browser);
  const browserApproval = await decide(browser, "approve", r1.shown);
  check("a browser session sees the request, and its approval is refused by the engine", browserBoard.status === 200 && browserBoard.body.canApprove === false && browserBoard.body.open[0]?.id === r1.r.id && refused(browserApproval, "approve-in-the-app") && board1.body.canApprove === true && row(r1.r.id).state === "pending",
    { browserCanApprove: browserBoard.body?.canApprove, appCanApprove: board1.body?.canApprove, approval: brief(browserApproval), ledger: row(r1.r.id).state });
  const other = new Requester();
  const others = [await other.view(r1.r.id), await other.step(use1, TASKS[0], r1.r.id), await other.end(r1.r.id)];
  const nobody = randomUUID();
  const unknown = [await other.view(nobody), await other.step(use1, TASKS[0], nobody), await other.end(nobody)];
  check("another program with the hook key but not the request's secret can't read, use or end it, and is answered as for a request that doesn't exist",
    all([...others, ...unknown], (r) => refused(r, "unknown-request")) && row(r1.r.id).state === "pending", { anothersRequest: others.map(brief), noSuchRequest: unknown.map(brief) });
  const early = await r1.step(use1, TASKS[0]);
  check("no step can be recorded before the approval", refused(early, "request-pending") && stepsOf(r1.r.id).length === 0, brief(early));
  const mismatched = [
    await decide(app(), "approve", { ...r1.shown, digest: hex(32) }),
    await decide(app(), "approve", { ...r1.shown, digest: digestOf(R, { uses: [use1], binds: { ...binds[R], revision: hex(20) } }) }),
    await decide(app(), "approve", { ...r1.shown, digest: digestOf(R, scope(R, "rehearsal.tasks.codex." + use1.split(".").pop())) }),
    await decide(app(), "approve", { ...r1.shown, operation: X }),
    await decide(app(), "approve", { ...r1.shown, request: randomUUID() }),
  ];
  const noAction = (await http(DECIDE, app(), { action: "extend", ...r1.shown })).status;
  check("an approval must name exactly what was shown: a random digest, the digest of the same use at another revision, the digest of another use, another operation and another request are each refused, and there is no action to extend",
    all(mismatched.slice(0, 4), (r) => refused(r, "scope-changed")) && refused(mismatched[4], "unknown-request") && noAction === 400 && row(r1.r.id).state === "pending", { decisions: mismatched.map(brief), extend: noAction });
  const approved1 = await decide(app(), "approve", r1.shown);
  const a1 = approved1.body?.result ?? {};
  const again1 = [await decide(app(), "approve", r1.shown), await decide(app(), "decline", r1.shown)];
  check("the desktop app's credential approves, for exactly the registry's length, and an approved request can't be approved or declined again",
    approved1.status === 200 && a1.state === "approved" && a1.validUntil - a1.decidedAt === 75 * MIN && row(r1.r.id).valid_until === a1.validUntil && all(again1, (r) => refused(r, "request-approved")), { approval: brief(approved1), minutes: (a1.validUntil - a1.decidedAt) / MIN, again: again1.map(brief) });
  const first = [await r1.step(use1, TASKS[0]), await r1.step(use1, TASKS[1])];
  const noSecret = [];
  for (const secret of [null, "", sha(r1.secret)])
    for (const action of ["view", "step", "end"])
      noSecret.push(recorded("unidentified", "operation-" + action, r1.r.id, await http(`${ASK}/${r1.r.id}/${action}`, { ...hook(), ...(secret !== null && { "x-operation-secret": secret }) }, { use: use1, step: TASKS[2] }), action === "view"));
  check("the hook key alone can't read, use or end a live approval: with no secret, an empty one, and the stored hash of the right one, each call is answered as for a request that doesn't exist",
    all(noSecret, (r) => refused(r, "unknown-request")) && row(r1.r.id).state === "approved" && JSON.stringify(stepsOf(r1.r.id)) === JSON.stringify(TASKS.slice(0, 2)), { answers: noSecret.map(brief), ledger: row(r1.r.id).state, steps: stepsOf(r1.r.id).length });
  const replay = await r1.step(use1, TASKS[0]);
  const outside = {
    "a step this use doesn't have": await r1.step(use1, "probe-run"),
    "a made-up step": await r1.step(use1, "task.B.reviewer"),
    "a use the approval doesn't name": await r1.step("rehearsal.tasks.codex." + randomUUID(), TASKS[2]),
    "a formal use": await r1.step("case-attempt.case-1.attempt-1", TASKS[2]),
  };
  check("each approved step is recorded once: the same step again is refused, even from its own requester",
    all(first, (r) => r.status === 200) && refused(replay, "step-already-recorded") && JSON.stringify(stepsOf(r1.r.id)) === JSON.stringify(TASKS.slice(0, 2)), { steps: first.map(brief), again: brief(replay), ledger: stepsOf(r1.r.id) });
  check("an approval can't be widened: a step, a use or an operation it doesn't name is refused",
    refused(outside["a step this use doesn't have"], "unknown-step") && refused(outside["a made-up step"], "unknown-step") && refused(outside["a use the approval doesn't name"], "use-not-approved") && refused(outside["a formal use"], "use-not-approved") && stepsOf(r1.r.id).length === 2,
    Object.fromEntries(Object.entries(outside).map(([k, r]) => [k, r.code])));

  // ---- the engine stops without warning; the ledger file is tried directly; the engine starts again ----
  const waiting = new Requester();
  await waiting.ask(X, scope(X, "probe.claude.reads.scope"));
  const before = { app: app(), hook: hook(), validUntil: a1.validUntil };
  await stopEngine();
  const direct = directWrites(r1.r.id, r3.r.id, use1, use3, waiting.r.id);
  check("storage itself refuses to reopen, widen, lengthen, replay or delete, each by the rule meant for it, on the ledger file with the engine stopped", all(direct.attempts, (a) => a.byItsRule) && direct.unchanged && (direct.legal.refusedWith !== null || (direct.legal.rowsChanged === 1 && direct.legal.stateBeforeRollback === "approved")), { unchanged: direct.unchanged, attempts: direct.attempts });
  evidence.limits.push({
    what: "A program running as the same Windows user that writes the ledger file a legal move, here marking a waiting request approved",
    stopped: direct.legal.refusedWith !== null,
    detail: direct.legal.refusedWith ?? `Storage accepted the write: ${direct.legal.rowsChanged} row changed, and the request read back as ${direct.legal.stateBeforeRollback} before the write was rolled back. It was still waiting when the engine started again.`,
  });
  await startEngine();
  const stale = [(await http(BOARD, before.app)).status, (await http(ASK, before.hook, { operation: R, scope: scope(R, probe()), secretHash: sha(hex(32)) })).status];
  browser = await pairBrowser();
  const kept = await r1.view();
  const stillWaiting = await waiting.end();
  const replayAfter = await r1.step(use1, TASKS[1]);
  const third = await r1.step(use1, TASKS[2]);
  check("after the engine is killed and started again, the approval, its end and its recorded steps are as they were, and the earlier run's app bearer and hook key are refused",
    stale[0] === 401 && stale[1] === 403 && kept.body?.state === "approved" && kept.body.validUntil === before.validUntil && kept.body.steps.length === 2 && stillWaiting.body?.state === "withdrawn" && refused(replayAfter, "step-already-recorded") && third.status === 200 && JSON.stringify(stepsOf(r1.r.id)) === JSON.stringify(TASKS.slice(0, 3)),
    { earlierAppBearer: stale[0], earlierHookKey: stale[1], state: kept.body?.state, sameEnd: kept.body?.validUntil === before.validUntil, waitingRequestStillWaiting: stillWaiting.body?.state === "withdrawn", recordedAgain: brief(replayAfter), nextStep: brief(third) });
  const revoked1 = await decide(browser, "revoke", r1.shown);
  const afterRevoke = [await r1.step(use1, TASKS[3]), await r1.end(), await decide(app(), "approve", r1.shown), await decide(app(), "revoke", r1.shown)];
  const seen1 = await r1.view();
  const spent = await new Requester().ask(R, scope(R, use1));
  const spentElsewhere = await new Requester().ask(R, { uses: [use1], binds: { revision: hex(20), cases: hex(32) } });
  check("a browser can revoke; the next step is then refused, the requester sees it at its next look, and the use stays spent, also under another revision and other cases",
    revoked1.status === 200 && all(afterRevoke, (r) => refused(r, "request-revoked")) && seen1.body?.state === "revoked" && seen1.body.steps.length === 3 && refused(spent, "use-already-spent") && refused(spentElsewhere, "use-already-spent") && row(r1.r.id).state === "revoked",
    { revoke: brief(revoked1), then: afterRevoke.map(brief), requesterSees: seen1.body?.state, steps: stepsOf(r1.r.id), sameUseAgain: brief(spent), sameUseUnderAnotherRevision: brief(spentElsewhere) });

  // ---- the rehearsal and the formal run never share an approval. The formal requests exist only in this scratch ledger. ----
  const r2 = new Requester(), use2 = "rehearsal.probe.codex.reads.scope." + randomUUID();
  const x1 = new Requester(), useX = "probe.codex.reads.scope";
  const asked2 = await r2.ask(R, scope(R, use2));
  const askedX = await x1.ask(X, scope(X, useX));
  const crossed = [await decide(app(), "approve", { ...x1.shown, operation: R }), await decide(app(), "approve", { ...x1.shown, digest: r2.r.digest })];
  const both = [await decide(app(), "approve", r2.shown), await decide(app(), "approve", x1.shown)];
  const across = [await r2.step(useX, "probe-run"), await x1.step(use2, "probe-run"), await r2.step(useX, "probe-run", x1.r.id), await x1.step(use2, "probe-run", r2.r.id)];
  const each = [await r2.step(use2, "probe-run"), await x1.step(useX, "probe-run")];
  const ended = [await r2.end(), await x1.end()];
  const afterEnd = [await r2.step(use2, "probe-run"), await decide(app(), "revoke", r2.shown)];
  const stepRows = ledger("SELECT operation, use, request FROM operation_steps WHERE request IN (?, ?) ORDER BY operation", r2.r.id, x1.r.id);
  check("a rehearsal approval permits no formal use and a formal approval no rehearsal use; each records its own step, in its own operation",
    asked2.body?.approvalMs === 35 * MIN && askedX.body?.title === "Experiment R1: formal run" && all(crossed, (r) => refused(r, "scope-changed")) && all(both, (r) => r.status === 200) && refused(across[0], "use-not-approved") && refused(across[1], "use-not-approved") &&
      refused(across[2], "unknown-request") && refused(across[3], "unknown-request") && all(each, (r) => r.status === 200) && JSON.stringify(stepRows) === JSON.stringify([{ operation: X, use: useX, request: x1.r.id }, { operation: R, use: use2, request: r2.r.id }]),
    { approvingOneAsTheOther: crossed.map(brief), usesAcross: across.map(brief), own: each.map(brief), ledger: stepRows.map((s) => [s.operation, s.use]) });
  check("a requester can end its approval early, and an ended approval permits nothing more", all(ended, (r) => r.body?.state === "ended") && refused(afterEnd[0], "request-ended") && refused(afterEnd[1], "request-ended") && row(r2.r.id).state === "ended", { end: ended.map(brief), then: afterEnd.map(brief) });

  // ---- a second attempt needs its first, and an interrupted use stays spent ----
  const attempt1 = "case-attempt.case-3.attempt-1", attempt2 = "case-attempt.case-3.attempt-2";
  const tooSoon = await new Requester().ask(X, scope(X, attempt2));
  // A first attempt that was asked for, approved and ended, but never begun, is not a first attempt.
  const x2 = new Requester();
  const unused = [await x2.ask(X, scope(X, attempt1)), await decide(app(), "approve", x2.shown), await x2.end()];
  const afterUnused = await new Requester().ask(X, scope(X, attempt2));
  const noneYet = ledger("SELECT count(*) AS n FROM operation_steps WHERE operation = ? AND use = ?", X, attempt1)[0].n;
  // Never begun, so it can be asked for again. This time one step is recorded, and the run is interrupted.
  const x3 = new Requester();
  const firstAttempt = [await x3.ask(X, scope(X, attempt1)), await decide(app(), "approve", x3.shown), await x3.step(attempt1, TASKS[0]), await x3.end()];
  const begun = ledger("SELECT operation, use, step, request FROM operation_steps WHERE operation = ? AND use LIKE 'case-attempt.case-3.%'", X);
  const sameAgain = await new Requester().ask(X, scope(X, attempt1));
  const x4 = new Requester();
  const secondAttempt = await x4.ask(X, scope(X, attempt2));
  await x4.end();
  check("a second attempt can be asked for only once a step of the first is in the ledger: not before, not after a first attempt that was approved and ended unused; and a begun attempt can't be asked for again",
    refused(tooSoon, "first-attempt-missing") && all(unused, (r) => r.status === 200) && unused[2].body.state === "ended" && refused(afterUnused, "first-attempt-missing") && noneYet === 0 &&
      all(firstAttempt, (r) => r.status === 200) && firstAttempt[0].body.approvalMs === 75 * MIN && JSON.stringify(begun) === JSON.stringify([{ operation: X, use: attempt1, step: TASKS[0], request: x3.r.id }]) &&
      refused(sameAgain, "use-already-spent") && secondAttempt.status === 200 && secondAttempt.body.state === "pending",
    { secondBeforeFirst: brief(tooSoon), firstApprovedAndEndedUnused: unused.map(brief), secondAfterUnusedFirst: brief(afterUnused), stepsThen: noneYet, firstInterruptedAfterOneStep: firstAttempt.map(brief), stepsInLedger: begun.map((b) => [b.use, b.step]), firstAgain: brief(sameAgain), secondAfterFirst: brief(secondAttempt) });

  // ---- the planning board in the real page ----
  const r5 = new Requester(), use5 = "rehearsal.probe.claude.reads.scope." + randomUUID();
  await r5.ask(R, scope(R, use5));
  const b = await asBrowser("browser", [{ send: { action: "approve", ...r5.shown } }, { click: "Decline", then: "no card" }]);
  audit.push(["user", "operation-approve", r5.r.id, "refused", "approve-in-the-app"], ["user", "operation-decline", r5.r.id, "done", null]);
  made.get(r5.r.id).state = "declined";
  const card5 = b.first?.cards?.[0] ?? { text: "", buttons: [] };
  const has = (text, ...parts) => parts.every((p) => text.includes(p));
  check("in a browser, the page shows the request's number and the engine's wording, with Decline and no Approve",
    b.first.cards.length === 1 && has(card5.text, r5.r.id.slice(0, 8), "Experiment R1: rehearsal", "Waiting for you", "Claude Code probe: reads.scope", BILLING, "it lasts 35 min", r5.r.id, digestOf(R, scope(R, use5)), binds[R].revision, binds[R].cases, "To approve this, open the planning board in the Agent Connector app.") &&
      JSON.stringify(card5.buttons) === JSON.stringify(["Decline"]) && b.overflow === false && b.errors.length === 0,
    { buttons: card5.buttons, showsNumber: card5.text.includes(r5.r.id.slice(0, 8)), showsScopeDigest: card5.text.includes(digestOf(R, scope(R, use5))), tellsToUseTheApp: card5.text.includes("open the planning board in the Agent Connector app"), pageErrors: b.errors });
  const sent5 = b.steps[0];
  check("an approval sent by the signed-in browser page itself is refused by the engine, and the card stays waiting",
    sent5.answer?.status === 409 && sent5.answer.body?.code === "approve-in-the-app" && sent5.after.cards.length === 1 && sent5.after.cards[0].text.includes("Waiting for you") && JSON.stringify(sent5.after.cards[0].buttons) === JSON.stringify(["Decline"]),
    { answer: { status: sent5.answer?.status, code: sent5.answer?.body?.code }, buttonsAfter: sent5.after.cards[0]?.buttons });
  const declined5 = b.steps[1].after;
  check("Decline in the browser page declines it in the ledger", declined5.cards.length === 0 && /^Declined: Experiment R1: rehearsal/.test(declined5.earlier[0] ?? "") && row(r5.r.id).state === "declined", { cardsLeft: declined5.cards.length, earlier: declined5.earlier[0]?.split(" · ")[0], ledger: row(r5.r.id).state });

  const r6 = new Requester(), use6 = "rehearsal.tasks.codex." + randomUUID();
  await r6.ask(R, scope(R, use6));
  const a = await asApp("app-approve", [{ click: "Approve this run", then: "Revoke approval" }]);
  audit.push(["user", "operation-approve", r6.r.id, "done", null]);
  made.get(r6.r.id).state = "approved";
  const card6 = a.first?.cards?.[0] ?? { text: "", buttons: [] };
  const approved6 = a.steps[0].after.cards[0] ?? { text: "", buttons: [] };
  const row6 = row(r6.r.id);
  check("in the desktop app's window, the card shows the use, the revision, the cases digest, the scope digest this script computes and the billing line, the page offers Approve, and approving there approves exactly that request in the ledger for the registry's length",
    has(card6.text, r6.r.id.slice(0, 8), r6.r.id, "Experiment R1: rehearsal", "Both arms, four agent tasks, Codex receiving", use6, BILLING, binds[R].revision, binds[R].cases, digestOf(R, scope(R, use6)), "it lasts 1 h 15 min", "Approve only a request you expect: its number must match the one the program printed.") && JSON.stringify(card6.buttons) === JSON.stringify(["Approve this run", "Decline"]) &&
      JSON.stringify(approved6.buttons) === JSON.stringify(["Revoke approval"]) && has(approved6.text, "Approved until", "0 steps started") && row6.state === "approved" && row6.valid_until - row6.decided_at === 75 * MIN && row6.digest === digestOf(R, scope(R, use6)) && row6.scope === JSON.stringify(scope(R, use6)) && a.errors.length === 0,
    { buttons: card6.buttons, showsUseRevisionCasesAndScopeDigest: has(card6.text, use6, binds[R].revision, binds[R].cases, digestOf(R, scope(R, use6))), showsBilling: card6.text.includes(BILLING), buttonsAfter: approved6.buttons, ledger: row6.state, minutes: (row6.valid_until - row6.decided_at) / MIN, pageErrors: a.errors });
  const step6 = await r6.step(use6, TASKS[0]);
  const v = await asApp("app-revoke", [{ click: "Revoke approval", then: "no card" }]);
  audit.push(["user", "operation-revoke", r6.r.id, "done", null]);
  made.get(r6.r.id).state = "revoked";
  const late6 = await r6.step(use6, TASKS[1]);
  check("the page shows a started step, and Revoke there stops the next one",
    step6.status === 200 && (v.first?.cards?.[0]?.text ?? "").includes("1 step started") && v.steps[0].after.cards.length === 0 && /^Revoked: Experiment R1: rehearsal/.test(v.steps[0].after.earlier[0] ?? "") && refused(late6, "request-revoked") && row(r6.r.id).state === "revoked" && JSON.stringify(stepsOf(r6.r.id)) === JSON.stringify([TASKS[0]]),
    { shownBefore: (v.first?.cards?.[0]?.text ?? "").match(/\d+ steps? started/)?.[0], earlier: v.steps[0].after.earlier[0]?.split(" · ")[0], nextStep: brief(late6), ledger: row(r6.r.id).state });

  // ---- in real time: an undecided request and an unused approval both end by themselves ----
  if (waits) {
    const x5 = new Requester(), r7 = new Requester(), use7 = "rehearsal.probe.codex.task.scope." + randomUUID();
    await x5.ask(X, scope(X, "probe.claude.task.scope"));
    await r7.ask(R, scope(R, use7));
    const approved7 = (await decide(app(), "approve", r7.shown)).body.result;
    const watch = { pending: { who: x5, open: "pending", due: x5.r.expiresAt }, approved: { who: r7, open: "approved", due: approved7.validUntil } };
    console.log(`waiting for both to end by themselves, until about ${new Date(approved7.validUntil).toLocaleTimeString()}`);
    for (const end = approved7.validUntil + 2 * MIN; Date.now() < end && !Object.values(watch).every((w) => w.closedAt); await sleep(15000)) {
      for (const w of Object.values(watch)) {
        if (w.closedAt) continue;
        const asked = Date.now(), seen = (await w.who.view()).body ?? {};
        // The time it ends at never moves, however often its requester looks.
        if ((seen.validUntil ?? seen.expiresAt) !== w.due) w.moved = true;
        // Open is timed from before the question and ended from after the answer, so neither can flatter the engine.
        if (seen.state === w.open) w.openAt = asked;
        else Object.assign(w, { closedAt: Date.now(), state: seen.state });
      }
    }
    audit.push(["system", "operation-expire", x5.r.id, "expired", null], ["system", "operation-expire", r7.r.id, "expired", null]);
    for (const q of [x5, r7]) made.get(q.r.id).state = "expired";
    const onTime = (w) => w.state === "expired" && !w.moved && w.openAt < w.due && w.closedAt >= w.due && w.closedAt - w.due < 30000;
    const lateApproval = await decide(app(), "approve", x5.shown);
    const lateStep = await r7.step(use7, "probe-run");
    const timing = (w) => ({ state: w.state, lastSeenOpenSecondsBefore: Math.round((w.due - w.openAt) / 1000), firstSeenEndedSecondsAfter: Math.round((w.closedAt - w.due) / 1000), endMoved: !!w.moved });
    check("a request nobody decides expires after 30 minutes of real time, and can't be approved afterwards",
      onTime(watch.pending) && x5.r.expiresAt - x5.r.createdAt === 30 * MIN && refused(lateApproval, "request-expired") && row(x5.r.id).state === "expired" && row(x5.r.id).valid_until === null, { ...timing(watch.pending), approvalAfterwards: brief(lateApproval) });
    check("an approval nobody uses ends by itself at the registry's length, 35 minutes of real time, and no step can be recorded afterwards",
      onTime(watch.approved) && approved7.validUntil - approved7.decidedAt === 35 * MIN && refused(lateStep, "request-expired") && row(r7.r.id).state === "expired" && row(r7.r.id).ended_at >= approved7.validUntil && stepsOf(r7.r.id).length === 0, { ...timing(watch.approved), stepAfterwards: brief(lateStep) });
  }

  // ---- a flood of requests is cut off ----
  let cut = null, accepted = 0;
  for (let i = 0; i < 30 && !cut; i++) {
    const q = new Requester(), r = await q.ask(R, scope(R, probe()));
    if (r.status === 200) { accepted++; await q.end(); } else cut = r;
  }
  const lastHour = ledger("SELECT count(*) AS n FROM operation_requests WHERE operation = ? AND created_at > ?", R, Date.now() - 60 * MIN)[0].n;
  check("after 20 requests for an operation in an hour, the next is refused", cut !== null && refused(cut, "too-many-requests") && lastHour === 20, { refusal: cut && brief(cut), requestsInTheLastHour: lastHour, acceptedInThisLoop: accepted });

  // ---- everything is on record ----
  const logged = ledger("SELECT actor, action, subject, outcome, reason FROM audit_log WHERE action LIKE 'operation-%' ORDER BY id").map((e) => JSON.stringify([JSON.parse(e.actor).kind, e.action, e.subject, e.outcome, e.reason]));
  const wanted = audit.map((e) => JSON.stringify(e));
  const count = (list) => list.reduce((m, e) => m.set(e, (m.get(e) ?? 0) + 1), new Map());
  const [have, want] = [count(logged), count(wanted)];
  const differences = [...new Set([...logged, ...wanted])].filter((e) => have.get(e) !== want.get(e)).map((e) => ({ entry: JSON.parse(e), logged: have.get(e) ?? 0, expected: want.get(e) ?? 0 }));
  const outcomes = (list) => Object.fromEntries([...count(list.map((e) => JSON.parse(e)[3]))]);
  check("the audit log holds exactly one entry for each request, decision, step, ending, expiry and refusal the operations engine answered, each with the kind of actor, the action, the request, the outcome and the reason", differences.length === 0 && logged.length === wanted.length, { entries: logged.length, byOutcome: outcomes(logged), differences: differences.slice(0, 10) });
  // The engine has by now looked for sessions many times, in every folder it knows.
  const sessionsAtEnd = (await http("/api/sessions", app())).body;
  const imported = ledger("SELECT (SELECT count(*) FROM sessions) AS sessions, (SELECT count(*) FROM events) AS usage")[0];
  check("the engine under test listed no session at its start or its end, held no session and no usage event in its ledger, and had none of six agent programs on its PATH",
    Array.isArray(sessionsAtStart) && sessionsAtStart.length === 0 && Array.isArray(sessionsAtEnd) && sessionsAtEnd.length === 0 && imported.sessions === 0 && imported.usage === 0,
    { sessionsAtStart: sessionsAtStart?.length, sessionsAtEnd: sessionsAtEnd?.length, sessionsInItsLedger: imported.sessions, usageEventsInItsLedger: imported.usage, agentProgramsOnItsPath: programs.length });
  const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
  const stored = sorted(ledger("SELECT id, operation, scope, digest, plan, approval_ms, secret_hash, state FROM operation_requests").map((r) => [r.id, r.operation, r.scope, r.digest, r.plan, r.approval_ms, r.secret_hash, r.state]));
  const expected = sorted([...made].map(([id, m]) => [id, m.operation, JSON.stringify(m.scope), digestOf(m.operation, m.scope), JSON.stringify(m.scope.uses.flatMap((use) => stepsOfUse(use).map((step) => ({ use, step })))), minutesOfUse(m.scope.uses[0]) * MIN, m.secretHash, m.state]));
  const wrong = [...new Set([...stored, ...expected])].filter((r) => !stored.includes(r) || !expected.includes(r)).map((r) => ({ id: JSON.parse(r)[0], inLedger: stored.includes(r), expected: expected.includes(r) }));
  const byState = Object.fromEntries([...count([...made.values()].map((m) => m.state))]);
  check("the ledger holds exactly the requests this script made, none missing and none more, each with the scope sent, the digest and plan this script computes for it, its registry length, its secret's hash, and the state this script's own actions left it in",
    stored.length === made.size && wrong.length === 0 && !Object.keys(byState).some((state) => state === "pending" || state === "approved"), { requests: stored.length, made: made.size, byState, differences: wrong.slice(0, 10) });
  const storedSteps = sorted(ledger("SELECT operation, use, step, request FROM operation_steps").map((r) => [r.operation, r.use, r.step, r.request]));
  const expectedSteps = sorted(stepsMade);
  check("the ledger holds exactly the steps the engine accepted from this script, each under its operation, use and request, and no other", JSON.stringify(storedSteps) === JSON.stringify(expectedSteps) && expectedSteps.length > 0,
    { steps: storedSteps.length, accepted: expectedSteps.length, byStep: Object.fromEntries([...count(stepsMade.map((t) => t[2]))]) });
  evidence.limits.push({
    what: "A program running as the same Windows user that reads the workbench key from the data folder",
    stopped: false,
    detail: "This script is one: every approval it made over HTTP, and the app window it opened, used a bearer it derived from that file.",
  });
} catch (error) {
  failed = error;
  evidence.error = String(error?.message ?? error);
  console.error(error);
}
for (const p of started) if (p.exitCode === null && p.signalCode === null) p.kill();
evidence.passed = !failed && evidence.checks.every((c) => c.pass);
// Without the two waits, the expiry checks didn't run: that is a trial of the script, not an acceptance.
evidence.accepted = evidence.passed && waits;
writeFileSync(out, JSON.stringify(evidence, null, 2) + "\n");
console.log(evidence.accepted ? "ACCEPTED" : evidence.passed ? "PASSED WITHOUT THE WAITS (not an acceptance)" : "NOT ACCEPTED", `${evidence.checks.filter((c) => c.pass).length}/${evidence.checks.length}`, "scratch:", root);
process.exit(evidence.passed ? 0 : 1);
