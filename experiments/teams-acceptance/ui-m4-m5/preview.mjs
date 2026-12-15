// An isolated preview of Shared Working State increment 3, milestones 4 and 5, on synthetic data. Windows only.
//   node preview.mjs <clean checkout at the stack's head, with the page built> <scratch folder>
// A private engine on ports 4391/4392 with its own data folder and three generated repositories. No agent process is
// started and no model is called: every agent reader of the engine (Claude Code, Codex, Grok, DeepSeek, Antigravity,
// Grok Bot) is pointed at an empty generated folder. Tasks and the three projects' modes go through the owner's own
// routes. Everything else is written by seed.mjs through the engine's own modules while the engine is stopped, with
// made-up session keys: no agent wrote it, and no such sessions exist. Stays alive until <scratch>/stop exists, then
// stops only the engine it started.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(process.argv[2]);
const scratch = resolve(process.argv[3]);
const here = fileURLToPath(new URL(".", import.meta.url));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
if (git(repo, "status", "--porcelain")) throw Error("The checkout must be clean.");
const revision = git(repo, "rev-parse", "HEAD");
const { appBearer, readServerFile } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-teams45-preview-")));
const data = join(root, "data");
const empty = join(root, "empty");
const folders = { storefront: join(root, "storefront"), docs: join(root, "docs-site"), legacy: join(root, "legacy-importer") };
for (const d of [data, empty, ...Object.values(folders)]) mkdirSync(d);
for (const d of Object.values(folders)) git(d, "init", "-q");
// Workspace only: a linked worktree of the generated docs repository, for check-workstreams.cjs to bind and move away.
if (process.argv.includes("--workspace")) {
  const own = ["user.name=Synthetic", "user.email=synthetic@example.invalid", "commit.gpgsign=false", "core.hooksPath=" + empty].flatMap((c) => ["-c", c]);
  git(folders.docs, ...own, "commit", "-q", "--allow-empty", "-m", "Synthetic");
  git(folders.docs, ...own, "worktree", "add", "-q", "-b", "synthetic-tree", join(root, "docs-tree"));
}
const base = Object.fromEntries(["SystemRoot", "PATH", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ComSpec", "PATHEXT", "windir"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const env = {
  ...base, CLAUDE_CONFIG_DIR: empty, CODEX_HOME: empty, GROK_HOME: empty, DSH_HOME: empty, ANTIGRAVITY_HOME: empty, GROK_BOT_DIR: empty,
  AGENT_CONNECTOR_DATA: data, AGENT_CONNECTOR_PORT: "4391", AGENT_CONNECTOR_RELAY_PORT: "4392", AGENT_CONNECTOR_NO_CODEX_TRUST: "1",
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
async function owner(path, body) {
  const bearer = appBearer(readFileSync(join(data, "workbench-key"), "utf8").trim(), readServerFile(data));
  const r = await fetch("http://127.0.0.1:4391" + path, { method: body ? "POST" : "GET", headers: { authorization: "Bearer " + bearer, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const ok = async (path, body) => { const r = await owner(path, body); if (r.status !== 200) throw Error(path + " " + r.status + " " + JSON.stringify(r.body)); return r.body; };
const W = "/api/v1/working-state/";
const state = () => writeFileSync(join(scratch, "state.json"), JSON.stringify({ revision, root, data, repo, pids: { script: process.pid, engine: engine?.pid } }, null, 2));
// The synthetic author starts after checkout creation and before taking the seeded claims.
const began = process.argv.includes("--suggestions") ? new Date().toISOString() : undefined;
const task = (id, project, title, objective, acceptance, more = {}) => ({ id, title, objective, acceptance, project, ...more });
async function shutdown(code) {
  if (engine && engine.exitCode === null && engine.signalCode === null) await stopEngine();
  process.exit(code);
}

try {
  await startEngine();
  state();
  await ok("/api/v1/messaging/policy", { enabled: true });
  const S = folders.storefront, D = folders.docs, L = folders.legacy;
  await ok(W + "tasks", { action: "import", file: { schema: "tasks/1", tasks: [
    task("sf-cart-cap", S, "Cap the quantity of one item in a cart", "A cart accepts any quantity today. Refuse a quantity above a per-product cap.", ["A quantity above the cap is refused", "The cap is configurable per product"]),
    task("sf-rounding", S, "Round checkout totals half-up", "Totals are truncated to the cent. Round half-up at the last step only.", ["Totals round half-up to the cent", "Rounding happens once, on the final total"]),
    task("sf-shipping", S, "Refresh the shipping-rate table", "Load the carrier's new rates and keep the old table for earlier orders.", ["New rates apply to new orders", "Orders placed earlier keep their rate"]),
    task("sf-email", S, "Send an order-confirmation email", "Send one email when an order is paid, with its items and total.", ["One email is sent per paid order", "The email lists items and total"]),
    task("sf-translate", S, "Translate the checkout page into French", "Add the French strings for the checkout page.", ["Every checkout string has a French text"]),
    task("sf-returns-doc", S, "Document the returns flow", "Write the returns flow for support staff.", ["The page covers refunds and exchanges"]),
    task("sf-search", S, "Add search to the order history", "Let a shopper find an earlier order by item name.", ["Orders are found by item name"]),
    task("ds-links", D, "Fix broken links in the install guide", "Several links in the install guide go nowhere.", ["No link in the install guide is broken", "The link check runs in CI"]),
    task("ds-troubleshooting", D, "Add a troubleshooting page", "Collect the five most common install problems and their fixes.", ["The page lists five problems with fixes", "It is linked from the install guide"]),
    task("ds-style", D, "Apply the style guide to the reference pages", "Bring the reference pages in line with the style guide.", ["Headings follow the style guide", "Code samples are checked"]),
    task("ds-faq", D, "Write the FAQ", "Answer the ten questions support hears most.", ["Ten questions are answered"]),
    task("ds-glossary", D, "Add a glossary", "Define the terms the guides use.", ["Every term in the install guide is defined"]),
    // Workspace only: two tasks one listed session holds at once (seed.mjs).
    ...(process.argv.includes("--workspace")
      ? [
          task("ds-redirects", D, "Redirect the renamed pages", "Old page addresses should lead to the new ones.", ["Every renamed page redirects"]),
          task("ds-sitemap", D, "Regenerate the sitemap", "The sitemap still lists the old addresses.", ["The sitemap lists current pages only"]),
        ]
      : []),
    task("li-archive", L, "Archive the old import scripts", "Move the retired import scripts out of the main tree.", ["The scripts are moved"]),
  ] } });
  const board = await ok(W + "board");
  const pid = (id) => board.tasks.find((t) => t.id === id).project;
  const P = { storefront: pid("sf-cart-cap"), docs: pid("ds-links"), legacy: pid("li-archive") };
  await ok(W + "projects", { project: P.storefront, mode: "allow" });
  await ok(W + "projects", { project: P.docs, mode: "ask" });
  await ok(W + "projects", { project: P.legacy, mode: "off" });
  await stopEngine();
  writeFileSync(join(root, "seed.json"), JSON.stringify({ data, P }));
  process.stdout.write(execFileSync(process.execPath, [join(here, "seed.mjs"), join(root, "seed.json"), ...(process.argv.includes("--workspace") ? ["--workspace"] : []),...(process.argv.includes("--roles") ? ["--roles"] : [])], { cwd: repo, env, encoding: "utf8" }));
  if (process.argv.includes("--dry")) { console.log("DRY RUN DONE " + root); process.exit(0); }
  // Optional synthetic native hierarchy for the production Workbench test only.
  if (process.argv.includes("--workspace")) {
    const dir = join(empty, "sessions");

    mkdirSync(dir, { recursive: true });
    const parent = "019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d74";
    // A parent, its native child, and a session of its own that the seed gives two claims and an earlier review.
    const child = parent.slice(0, -1) + "5";
    for (const id of [parent, child, parent.slice(0, -1) + "6"]) {
      const timestamp = began ?? new Date().toISOString(),
        title = id === parent ? "Synthetic handoff" : id === child ? "Synthetic child" : "Synthetic author";
      const items = [];
      const add = (type, payload) => items.push(JSON.stringify({ timestamp, type, payload }));
      add("session_meta", {
        id,
        cwd: join(root, "docs-site"),
        timestamp,
        originator: "codex_cli_rs",
        source: id !== child ? "cli" : { subagent: { thread_spawn: { parent_thread_id: parent, agent_nickname: "Synthetic child" } } },
      });
      add("event_msg", { type: "task_started", turn_id: "r" });
      add("event_msg", { type: "user_message", message: title });
      add("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: title }] });
      add("response_item", {
        type: "function_call",
        name: "update_plan",
        call_id: "p",
        arguments: JSON.stringify({ plan: [{ step: "Verify sample", status: "in_progress" }] }),
      });
      add("response_item", { type: "function_call_output", call_id: "p", output: "Plan updated" });
      add("event_msg", {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0 } },
      });
      writeFileSync(join(dir, "rollout-2026-12-12T22-00-00-" + id + ".jsonl"), items.join("\n") + "\n");
    }
  }
  await startEngine();
  state();
  const after = await ok(W + "board");
  const all = await ok("/api/sessions");
  console.log(JSON.stringify({ tasks: after.tasks.length, designations: after.designations.length, sessions: all.length }));
  console.log("READY http://127.0.0.1:4391/  revision " + revision + "  root " + root);
  await until("stop", () => existsSync(join(scratch, "stop")), 2 ** 31 - 1);
  await shutdown(0);
} catch (error) {
  console.error("PREVIEW FAILED", error);
  await shutdown(1);
}
