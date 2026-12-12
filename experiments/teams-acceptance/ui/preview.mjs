// An isolated preview of Shared Working State increment 3 (M1 to M3) on synthetic data. Windows only.
//   node preview.mjs <clean checkout at the stack's head> <scratch folder>
// A private engine on ports 4391/4392 with its own data folder, three generated repositories, and three Claude Code
// processes that are sent one one-word prompt each (so the workbench lists them by name) and then sit idle. Tasks,
// settings, guidelines and the roles of those sessions go through the owner's own routes. What an agent would have
// written (claims, notes, reports, proposals) is written by seed.mjs through the engine's own modules while the engine
// is stopped: no agent wrote it. Stays alive until <scratch>/stop exists, then stops only what it started.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(process.argv[2]);
const scratch = resolve(process.argv[3]);
// --dry: no Claude Code process is started and no role is given to one. The engine still starts, the tasks are
// imported, and seed.mjs runs on the generated ledger with made-up session ids (the made-up Codex key's role
// included); then everything stops before the engine would be started again.
const dry = process.argv.includes("--dry");
const here = fileURLToPath(new URL(".", import.meta.url));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
if (git(repo, "status", "--porcelain")) throw Error("The checkout must be clean.");
const revision = git(repo, "rev-parse", "HEAD");
const { appBearer, readServerFile } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-teams-preview-")));
const data = join(root, "data");
const folders = { storefront: join(root, "storefront"), docs: join(root, "docs-site"), legacy: join(root, "legacy-importer") };
for (const d of [data, join(root, "empty"), ...Object.values(folders)]) mkdirSync(d);
for (const d of Object.values(folders)) git(d, "init", "-q");
const qual = join(process.env.LOCALAPPDATA, "AgentConnectorQualification");
const base = Object.fromEntries(["SystemRoot", "PATH", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ComSpec", "PATHEXT", "windir"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const env = {
  ...base, CLAUDE_CONFIG_DIR: join(qual, "ClaudeSubscription", "config"), CODEX_HOME: join(qual, "CodexSubscription"), DISABLE_AUTOUPDATER: "1",
  GROK_HOME: join(root, "empty"), DSH_HOME: join(root, "empty"), ANTIGRAVITY_HOME: join(root, "empty"), GROK_BOT_DIR: join(root, "empty"),
  AGENT_CONNECTOR_DATA: data, AGENT_CONNECTOR_PORT: "4391", AGENT_CONNECTOR_RELAY_PORT: "4392", AGENT_CONNECTOR_NO_CODEX_TRUST: "1",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, ms = 30000) => { const t = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t > ms) throw Error("Timed out: " + what); await sleep(250); } };

let engine;
const children = [];
async function startEngine() {
  engine = spawn(process.execPath, ["src/main.ts"], { cwd: repo, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  engine.stderr.on("data", (d) => process.stderr.write(d));
  await until("engine", async () => { const s = readServerFile(data); return s?.pid === engine.pid && (await fetch("http://127.0.0.1:4391/api/v1/engine").then((r) => r.ok, () => false)); });
}
const stopEngine = async () => { const gone = new Promise((r) => engine.once("close", r)); engine.kill(); await gone; };
async function owner(path, body) {
  const bearer = appBearer(readFileSync(join(data, "workbench-key"), "utf8").trim(), readServerFile(data));
  const r = await fetch("http://127.0.0.1:4391" + path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + bearer, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const ok = async (path, body) => { const r = await owner(path, body); if (r.status !== 200) throw Error(path + " " + r.status + " " + JSON.stringify(r.body)); return r.body; };
const W = "/api/v1/working-state/";
const state = () => writeFileSync(join(scratch, "state.json"), JSON.stringify({ revision, root, data, repo, pids: { script: process.pid, engine: engine?.pid, claude: children.map((c) => c.pid) } }, null, 2));

const exe = join(process.env.USERPROFILE, ".local", "bin", "claude.exe");
const mcp = join(root, "mcp.json");
writeFileSync(mcp, JSON.stringify({ mcpServers: { ac: { command: process.execPath, args: [join(repo, "src/relay/relay.ts"), "--client", "claude", "--session-env", "CLAUDE_CODE_SESSION_ID"], env: { AGENT_CONNECTOR_DATA: data } } } }));
/** A Claude Code process with no tools it may use. It is sent one prompt, so that it has a transcript, and then waits. */
function claude(cwd, label) {
  const id = randomUUID();
  const p = spawn(exe, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--restricted", "--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true, forceLoginMethod: "claudeai" }), "--strict-mcp-config", "--mcp-config", mcp, "--tools", "", "--permission-mode", "dontAsk", "--disable-slash-commands", "--session-id", id, "--model", "haiku"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  children.push(p);
  const s = { id, key: "claude:" + id, p, overage: false };
  s.replied = new Promise((res, rej) => {
    createInterface({ input: p.stdout }).on("line", (l) => {
      let m; try { m = JSON.parse(l); } catch { return; }
      if (m.type === "rate_limit_event" && (m.rate_limit_info?.isUsingOverage || m.rate_limit_info?.status === "rejected")) { s.overage = true; rej(Error("Included usage unavailable; stopping.")); }
      if (m.type === "result") res(m.result);
    });
    setTimeout(() => rej(Error(label + ": no reply")), 120000).unref();
  });
  p.stdin.write(JSON.stringify({ type: "user", session_id: id, parent_tool_use_id: null, message: { role: "user", content: `${label}. This is a generated preview on synthetic data; there is nothing to do. Reply with only the word ready.` } }) + "\n");
  return s;
}

const task = (id, project, title, objective, acceptance, more = {}) => ({ id, title, objective, acceptance, project, ...more });
async function shutdown(code) {
  for (const c of children) { if (c.exitCode === null) { c.stdin.end(); } }
  await sleep(1500);
  for (const c of children) if (c.exitCode === null) c.kill();
  if (engine && engine.exitCode === null) await stopEngine();
  process.exit(code);
}

try {
  await startEngine();
  state();
  await ok("/api/v1/messaging/policy", { enabled: true });
  const S = folders.storefront, D = folders.docs, L = folders.legacy;
  await ok(W + "tasks", { action: "import", file: { schema: "tasks/1", tasks: [
    task("sf-cart-cap", S, "Cap the quantity of one item in a cart", "A cart accepts any quantity today. Refuse a quantity above a per-product cap, with a message the shopper can act on.", ["A quantity above the cap is refused with a clear message", "The cap can be set per product", "Unit tests cover the cap and its message"]),
    task("sf-rounding", S, "Round checkout totals half-up", "Totals are truncated to the cent, so some orders are a cent short. Round half-up at the last step only.", ["Totals round half-up to the cent", "Rounding happens once, on the final total", "The tax report still reconciles"]),
    task("sf-shipping", S, "Refresh the shipping-rate table", "Load the carrier's new rates and keep the old table for orders placed before the change.", ["New rates apply to new orders", "Orders placed earlier keep their rate"]),
    task("sf-email", S, "Send an order-confirmation email", "Send one email when an order is paid, with its items and total.", ["One email is sent per paid order", "The email lists items and total", "A failed send is retried"]),
    task("sf-translate", S, "Translate the checkout page into French", "Add the French strings for the checkout page.", ["Every checkout string has a French text", "The language switch keeps the cart"]),
    task("sf-returns-doc", S, "Document the returns flow", "Write the returns flow for support staff, once rounding is settled.", ["The page covers refunds and exchanges"], { dependencies: ["sf-rounding"] }),
    task("ds-links", D, "Fix broken links in the install guide", "Several links in the install guide go nowhere.", ["No link in the install guide is broken", "The link check runs in CI"]),
    task("ds-troubleshooting", D, "Add a troubleshooting page", "Collect the five most common install problems and their fixes.", ["The page lists five problems with fixes", "It is linked from the install guide"]),
    task("li-archive", L, "Archive the old import scripts", "Move the retired import scripts out of the main tree.", ["The scripts are moved", "The README says where they went"]),
  ] } });
  const board = await ok(W + "board");
  const pid = (id) => board.tasks.find((t) => t.id === id).project;
  const P = { storefront: pid("sf-cart-cap"), docs: pid("ds-links"), legacy: pid("li-archive") };
  await ok(W + "projects", { project: P.storefront, mode: "allow" });
  await ok(W + "projects", { project: P.docs, mode: "ask" });
  await ok(W + "projects", { project: P.legacy, mode: "off" });
  const G = W + "guidelines";
  const texts = [
    "Report progress at least once a day on anything you hold.",
    "Report progress at least once a day on anything you hold.\nAsk me before changing anything under payments/.",
    "Report progress at least once a day on anything you hold.\nAsk me before changing anything under payments/.\nPrices are integers in cents: never use floating point for money.\nA completion proposal should name the commands you ran and anything you could not check.",
  ];
  let version = 0;
  for (const text of texts) version = (await ok(G, { project: P.storefront, text, expectedVersion: version })).result.version;
  await ok(G, { project: P.docs, text: "Write for someone installing for the first time.\nUse British spelling.\nLink to the reference pages instead of repeating them.", expectedVersion: 0 });

  const made = () => ({ id: randomUUID(), replied: Promise.resolve() });
  const A = dry ? made() : claude(S, "Storefront cart and email work"), B = dry ? made() : claude(S, "Storefront checkout work"), C = dry ? made() : claude(D, "Docs site work");
  state();
  await Promise.all([A, B, C].map((s) => s.replied));
  const DSG = W + "designations";
  if (!dry) {
  const candidatesOf = async (p) => (await ok(DSG + "/candidates?project=" + encodeURIComponent(p))).candidates.map((c) => c.session);
  await until("the sessions are placed", async () => { const s = await candidatesOf(P.storefront), d = await candidatesOf(P.docs); return s.includes(A.key) && s.includes(B.key) && d.includes(C.key); });
  const listed = await until("the sessions are listed", async () => { const all = (await ok("/api/sessions")); return [A, B, C].every((s) => all.some((x) => x.key === s.key)) && all; }, 45000).catch(() => null);
  console.log("workbench lists the three sessions:", !!listed);
  const des = async (project, session, role) => (await ok(DSG, { action: "designate", project, session, role })).result;
  await des(P.storefront, B.key, "leader");
  await des(P.storefront, A.key, "leader"); // replaces B as leader: an earlier role
  await des(P.storefront, B.key, "reviewer");
  const extra = await des(P.storefront, A.key, "reviewer");
  await ok(DSG, { action: "remove", designation: extra.designation }); // removed by the owner: an earlier role
  }

  await stopEngine();
  const codex = "019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d70";
  const seed = { data, P, sessions: { A: A.id, B: B.id, C: C.id }, codex };
  writeFileSync(join(root, "seed.json"), JSON.stringify(seed));
  process.stdout.write(execFileSync(process.execPath, [join(here, "seed.mjs"), join(root, "seed.json")], { cwd: repo, env, encoding: "utf8" }));
  if (dry) { console.log("DRY RUN DONE"); await shutdown(0); }
  await startEngine();
  state();
  const after = await ok(W + "board");
  const all = await ok("/api/sessions");
  console.log(JSON.stringify({ tasks: after.tasks.length, designations: after.designations.length, sessions: all.length, byAgent: Object.fromEntries([...new Set(all.map((s) => s.agent))].map((a) => [a, all.filter((s) => s.agent === a).length])) }));
  console.log("READY http://127.0.0.1:4391/  revision " + revision);
  await until("stop", () => existsSync(join(scratch, "stop")), 2 ** 31 - 1);
  await shutdown(0);
} catch (error) {
  console.error("PREVIEW FAILED", error);
  await shutdown(1);
}
