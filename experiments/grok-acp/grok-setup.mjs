// Everyday Grok Build setup for the owner's own Windows account. Run from the checkout the app runs from:
//
//   node experiments/grok-acp/grok-setup.mjs check     show the folders and what is ready. Changes nothing but the folders
//   node experiments/grok-acp/grok-setup.mjs login     your private sign-in, kept in a folder of its own
//   node experiments/grok-acp/grok-setup.mjs models    list the models the signed-in account offers. No model request
//   node experiments/grok-acp/grok-setup.mjs review [owner] [coding] [collaboration] [--workspace <folder>]
//                                                      record your review of the session types. Agent Connector must be closed
//
// It selects no release, trusts nothing, changes no billing setting and starts no session: those stay in
// Settings. The review is typed by a person at this window, never by an agent. The measurement and the
// record are done by src/native-qualification.ts of this checkout.
// test/grok-setup.test.ts rehearses the review with piped answers. That switch works only with the invented
// account of the offline checks, so it can never record a review of a real sign-in.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { baseEnvironment, loginEnvironment } from "./trial-environment.mjs";

const REPO = resolve(import.meta.dirname, "..", "..");
const source = (file) => import(pathToFileURL(join(REPO, "src", file)).href);
const args = process.argv.slice(2);
const mode = args[0] ?? "check";
function stop(reason) {
  console.error("\nStopped: " + reason);
  process.exit(1);
}
if (process.platform !== "win32") stop("this setup is for Windows.");
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const { config } = await source("config.ts");
const { GROK_BUILD } = await source("grok-managed.ts");
const { conversationMaxAge, trialConfig, trialProtocol } = await source("grok-native-policy.ts");
const { plainGrokProfile, separateGrokFolders } = await source("grok-installed.ts");

// The folders. The sign-in folder and the workspace are this setup's own, apart from the ordinary Grok CLI's.
const ROOT = join(process.env.LOCALAPPDATA ?? stop("LOCALAPPDATA is not set."), "AgentConnector", "GrokSessions");
const HOME = join(ROOT, "home");
const PROFILE = join(HOME, ".grok");
const WORKSPACE = resolve(flag("--workspace") ?? join(ROOT, "workspace"));
const CLIENT = flag("--client") ?? process.env.AGENT_CONNECTOR_GROK_ACP_EXE ?? stop("no Grok client is configured (AGENT_CONNECTOR_GROK_ACP_EXE).");
const LOGIN = join(PROFILE, "auth.json");

const realFolder = (path) => existsSync(path) && lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink() && realpathSync.native(path) === path;
for (const folder of [HOME, PROFILE, join(ROOT, "workspace")]) mkdirSync(folder, { recursive: true });
for (const folder of [HOME, PROFILE, WORKSPACE]) if (!realFolder(folder)) stop("not an ordinary folder at its own path: " + folder);
// The profile holds exactly the settings the product expects. Written once, never overwritten.
const settings = join(PROFILE, "config.toml");
if (!existsSync(settings)) writeFileSync(settings, trialConfig, { flag: "wx" });
const profileIntact = () => plainGrokProfile(PROFILE, WORKSPACE) && separateGrokFolders(PROFILE, WORKSPACE);
if (!profileIntact())
  stop("the sign-in folder does not hold exactly the expected settings, the workspace has its own .grok folder, or the folders overlap the ordinary Grok CLI's.");
const REHEARSAL_ACCOUNT = "auth0|user_SYNTHETIC";
const rehearsal = process.env.AC_GROK_SETUP_REHEARSAL === "1";
const clientBuild = existsSync(CLIENT) ? createHash("sha256").update(readFileSync(CLIENT)).digest("hex") : "";
if (!clientBuild || (!rehearsal && clientBuild !== GROK_BUILD.sha256)) stop("the Grok client at " + CLIENT + " is missing or is not build " + GROK_BUILD.version + ".");

const listening = (port) =>
  new Promise((done) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => (socket.destroy(), done(true))).once("error", () => done(false));
  });
const appRunning = await listening(config.port);

console.log("Checkout:   " + REPO);
console.log("Client:     " + CLIENT + (rehearsal ? "  (rehearsal stand-in)" : "  (build " + GROK_BUILD.version + ", verified)"));
console.log("Sign-in:    " + PROFILE + (existsSync(LOGIN) ? "  (signed in)" : "  (not signed in yet)"));
console.log("Workspace:  " + WORKSPACE);
console.log("App data:   " + config.dataDir + (appRunning ? "  (Agent Connector is running)" : "  (Agent Connector is closed)"));

if (mode === "check") process.exit(0);

if (mode === "login" || mode === "models") {
  let env;
  let scratch;
  if (mode === "login") {
    // A browser has to open, so the client keeps your real profile folders. Nothing else of this window is passed on.
    env = loginEnvironment(baseEnvironment(process.env), HOME);
    console.log("\nA browser opens at cursor.com. Sign in with the Cursor account your Grok plan is linked to.\n");
  } else {
    if (!existsSync(LOGIN)) stop("sign in first: node experiments/grok-acp/grok-setup.mjs login");
    scratch = join(ROOT, "client-scratch");
    if (existsSync(scratch)) rmSync(scratch, { recursive: true, maxRetries: 5, retryDelay: 200 });
    mkdirSync(scratch);
    const { privateEnvironment } = await source("grok-native-process.ts");
    env = privateEnvironment(HOME, scratch);
    console.log("");
  }
  const child = spawn(CLIENT, [mode], { cwd: scratch ?? ROOT, env, stdio: "inherit" });
  child.on("exit", (code) => {
    if (scratch)
      try {
        rmSync(scratch, { recursive: true, maxRetries: 5, retryDelay: 200 });
      } catch {}
    const intact = profileIntact();
    console.log(intact ? "\nThe sign-in folder still holds exactly the expected settings." : "\nWARNING: the sign-in folder's settings changed. Report this before going on.");
    if (mode === "login" && intact && code === 0) console.log("Next: node experiments/grok-acp/grok-setup.mjs models");
    process.exit(intact ? (code ?? 1) : 1);
  });
} else if (mode === "review") {
  await review();
} else stop("unknown command: " + mode);

async function review() {
  if (!rehearsal && (!process.stdin.isTTY || !process.stdout.isTTY)) stop("the review needs a person at this window. Piped or redirected input is refused.");
  if (appRunning) stop("Agent Connector is running. Quit it from its tray icon, run this again, then start it again.");
  if (!existsSync(join(config.dataDir, "ledger.db"))) stop("Agent Connector has not been started on this computer yet.");
  if (!existsSync(LOGIN)) stop("sign in first: node experiments/grok-acp/grok-setup.mjs login");
  const KINDS = {
    owner: {
      title: "OWNER CONVERSATION",
      what: "You type in the Workbench and Grok answers, turn after turn, until the session time ends. No file changes, no messages to other agents.",
      offline: "test/grok-workbench-trial.test.ts with a stand-in model: several turns, Stop between turns, close, and withdrawal of trust.",
      ref: "grok-workbench-trial.test.ts",
    },
    coding: {
      title: "CODING",
      what: "Grok can read ordinary files in the workspace and ask to change an existing one. You approve each change on a card. No shell, no new files.",
      offline: "coding-check.mjs on this client build with a scripted local model (22 December 2026), and the Workbench coding test.",
      ref: "coding-check.mjs, Workbench coding test",
    },
    collaboration: {
      title: "COLLABORATION",
      what: "Agents you approve can message this Grok session through Agent Connector and get its replies. A message from them starts a turn, which can be charged, without you sending anything.",
      offline: "peer-check.mjs on this client build with a stand-in messaging server (22 December 2026), and the Workbench peer test.",
      ref: "peer-check.mjs, Workbench peer test",
    },
  };
  const asked = args.slice(1).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--workspace" && all[i - 1] !== "--client");
  for (const kind of asked) if (!KINDS[kind]) stop("unknown session type: " + kind + ". Use owner, coding or collaboration.");
  const kinds = asked.length ? asked : Object.keys(KINDS);

  // One queue of typed lines, so piped rehearsal answers are not lost between questions.
  const lines = [];
  const waiting = [];
  let ended = false;
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
  rl.on("close", () => {
    ended = true;
    for (const give of waiting.splice(0)) give(null);
  });
  const ask = async (question) => {
    process.stdout.write(question + " ");
    const answer = lines.length ? lines.shift() : ended ? null : await new Promise((give) => waiting.push(give));
    if (!process.stdin.isTTY) console.log("");
    if (answer === null) stop("the input ended. Nothing more was recorded.");
    if (answer.trim().toLowerCase() === "stop") stop("you typed stop. Nothing more was recorded.");
    return answer.trim();
  };
  const askUntil = async (question, valid, hint) => {
    for (;;) {
      const answer = await ask(question);
      if (valid(answer)) return answer;
      console.log("  " + hint);
    }
  };
  const rule = () => console.log("\n" + "-".repeat(78));

  console.log("\nReview of Grok Build session types. It records what you type and decides nothing. Type stop to end.");

  // The sign-in, as the product reads it. Only the account, the route and the expiry are shown.
  const { grokNativePrincipal } = await source("agents/grok-quota.ts");
  const tenant = (await askUntil("\nA short label for the account that pays (letters, digits, - and _). Enter for personal:", (a) => a === "" || /^[A-Za-z0-9_-]{1,128}$/.test(a), "Use letters, digits, - and _ only.")) || "personal";
  const loginIdentity = () => {
    const stat = lstatSync(LOGIN, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(LOGIN) !== LOGIN || stat.size > 65_536n) throw Error();
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].join("/");
  };
  let principal;
  let loginRead;
  try {
    loginRead = loginIdentity();
    principal = grokNativePrincipal(JSON.parse(readFileSync(LOGIN, "utf8")), tenant);
  } catch {}
  if (!principal || !/^[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)?$/.test(principal.account) || !Number.isSafeInteger(principal.expires))
    stop("the product does not accept this sign-in: an unsupported form, more than one sign-in, a team sign-in or an expired one. Sign in again.");
  if (rehearsal && principal.account !== REHEARSAL_ACCOUNT) stop("a rehearsal works only with the invented account of the offline checks.");
  rule();
  console.log("SIGN-IN");
  console.log("  account:     " + principal.account);
  console.log("  route:       " + (principal.route === "cursor" ? "Cursor sign-in" : "xAI sign-in"));
  console.log("  valid until: " + new Date(principal.expires).toLocaleString());
  if ((await ask("Is this your own account? Type yes:")).toLowerCase() !== "yes") stop("the account was not confirmed. Nothing was recorded.");

  const model =
    (await askUntil(
      "\nModel, exactly as the models command listed it. Enter for grok-4.7:",
      (a) => a === "" || (/^grok-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(a) && a !== "grok-auto" && a.length <= 100),
      "A name like grok-4.7, as listed. grok-auto is not accepted.",
    )) || "grok-4.7";
  const reviewer = await askUntil("Your name, kept with the review:", (a) => a.length > 0 && a.length <= 60, "Type a name of up to 60 characters.");

  // One release per client, sign-in folder, workspace, model and account. A review that is still current keeps its expiry.
  // A new one lasts as long as a conversation review may, less a margin for this sitting.
  const { catalogAt, catalogPath } = await source("native-releases.ts");
  const binding = { installation: CLIENT, home: HOME, workspace: WORKSPACE, version: GROK_BUILD.version, build: clientBuild, model, account: principal.account, tenant };
  let current;
  try {
    current = catalogAt(catalogPath(config.dataDir)).find((r) => r.expires > Date.now() + 600_000 && Object.entries(binding).every(([key, value]) => r[key] === value));
  } catch {}
  const expires = current?.expires ?? Date.now() + conversationMaxAge - 3_600_000;
  const folder = join(ROOT, "reviews", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "candidate.json"), JSON.stringify({ ...binding, expires }, null, 2) + "\n", { flag: "wx" });
  const tool = join(REPO, "src", "native-qualification.ts");
  const run = (...rest) => spawnSync(process.execPath, [tool, ...rest], { encoding: "utf8", env: process.env, windowsHide: true });

  rule();
  console.log("WHAT THE REVIEW COVERS");
  console.log("  client:      Grok Build " + GROK_BUILD.version + " at " + CLIENT);
  console.log("  model:       " + model);
  console.log("  workspace:   " + WORKSPACE);
  console.log("  valid until: " + new Date(expires).toLocaleString() + (current ? "  (the current review's time)" : ""));
  console.log("\nFor every session type:");
  console.log("  - Grok runs as your Windows user and can read files outside the workspace.");
  console.log("  - Every turn can be charged. After a dropped connection the client can send a prompt again.");
  console.log("  - What exists so far: the supervised exchange of 22 December 2026 (this client build, grok-4.7, your Cursor");
  console.log("    account, reply AC_GROK_OK_01) and the offline checks named below. No session of these types has run on");
  console.log("    this setup yet, so the first live session is itself the check.");

  const date = new Date().toISOString().slice(0, 10);
  const firstExchange = "supervised-native.md, result of the supervised trial: 2026-12-22, client 2.0.15, grok-4.7, reply AC_GROK_OK_01";
  const reviews = [];
  for (const kind of kinds) {
    const { title, what, offline, ref } = KINDS[kind];
    const prepared = run("prepare", join(folder, "candidate.json"), kind);
    if (prepared.status !== 0) stop("the product refused to measure this setup for " + kind + ".\n" + (prepared.stderr ?? "").trim() + "\nNothing was recorded.");
    const draft = JSON.parse(prepared.stdout);
    if (draft.protocol !== trialProtocol || draft.mode !== kind || !/^[0-9a-f]{64}$/.test(draft.id) || draft.release.model !== model || draft.release.account !== principal.account)
      stop("unexpected measurement. Nothing was recorded.");
    rule();
    console.log(title);
    console.log("  " + what);
    console.log("  Offline evidence: " + offline);
    const answer = await askUntil("Type pass to approve starting, messaging, stopping, closing and billing for this session type, or skip:", (a) => ["pass", "skip"].includes(a.toLowerCase()), "Type pass or skip.");
    if (answer.toLowerCase() !== "pass") continue;
    const evidence = "Owner decision in person, " + date + ": offline evidence (" + ref + ") and the first exchange. Not yet run on this setup.";
    reviews.push({ kind, report: { ...draft, firstExchange, reviewedAt: 0, reviewer, results: Object.fromEntries(Object.keys(draft.results).map((op) => [op, { passed: true, evidence }])) } });
  }
  let loginNow;
  try {
    loginNow = loginIdentity();
  } catch {}
  if (loginNow !== loginRead) stop("the sign-in file changed during the review. Start again. Nothing was recorded.");
  if (!reviews.length) stop("no session type was approved. Nothing was recorded.");
  rule();
  console.log("TO BE RECORDED: " + reviews.map((r) => r.kind).join(", ") + "   reviewer: " + reviewer + "   model: " + model);
  if ((await ask("Type RECORD to record these decisions:")) !== "RECORD") stop("not confirmed. Nothing was recorded.");
  let failed = 0;
  for (const { kind, report } of reviews) {
    const file = join(folder, "reviewed-" + kind + ".json");
    writeFileSync(file, JSON.stringify({ ...report, reviewedAt: Date.now() - 1000 }, null, 2) + "\n", { flag: "wx" });
    const recorded = run("record", file);
    console.log("  " + kind + ": " + (recorded.status === 0 ? "recorded" : "REFUSED. " + (recorded.stderr ?? "").trim()));
    if (recorded.status !== 0) failed++;
  }
  rl.close();
  console.log("\nReview files: " + folder);
  if (failed) {
    console.log("Some decisions were refused. Usual causes: Agent Connector is running, or a current review has another expiry.");
    process.exit(2);
  }
  console.log("\nNext, in Agent Connector: Settings > Usage & Billing > Grok: Provider Managed. Then Settings > Agents >");
  console.log("Grok Build: choose the release for the session type, trust this installation, and start the session.");
  process.exit(0);
}
